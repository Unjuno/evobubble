// Actual loopback MCP socket and SQLite migration; no Sites deployment or external writes.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker from "../worker/index.mjs";

const migration = (file) => readFile(new URL("../drizzle/" + file, import.meta.url), "utf8");
const path = "/api/agent/mcp";
const scope = ["feedback_ack", "feedback_get"];
const toolsPath = new URL("../../docs/MCP_TOOLS.json", import.meta.url);

test("backfill, isolated feedback and acknowledgment across a fresh MCP lifecycle", async () => {
  const temp = await mkdtemp(join(tmpdir(), "evo-feedback-"));
  const file = join(temp, "fixture.sqlite3");
  let sqlite = new DatabaseSync(file, { enableForeignKeyConstraints: true });
  let active = worker, forwarded = 0;
  const db = {
    prepare(sql) {
      // The open path must not reach non-open board tables.
      assert.doesNotMatch(sql, /\bevo_(?:ext_\w+|owner_\w+|research_post)\b/);
      return { bind(...args) { return {
        exec() {
          const stmt = sqlite.prepare(sql);
          if (stmt.columns().length) return { success: true, results: stmt.all(...args), meta: { changes: 0 } };
          return { success: true, results: [], meta: { changes: stmt.run(...args).changes } };
        },
        async first() { return this.exec().results[0] ?? null; },
      }; } };
    },
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((s) => s.exec());
        sqlite.exec("COMMIT");
        return results;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
  };
  const env = { DB: db, EVO_AGENT_API_ENABLED: "1", EVO_AGENT_OPEN_BOARD_ENABLED: "1",
    EVO_AGENT_ENROLL_ENABLED: "1", EVO_AGENT_KNOWLEDGE_ENABLED: "1" };
  for (const m of ["0001_external_agent_pilot.sql", "0002_open_agent_board.sql",
    "0003_open_optimization_knowledge.sql"]) sqlite.exec(await migration(m));
  sqlite.exec("CREATE TABLE evo_owner_evaluation(sentinel TEXT); INSERT INTO evo_owner_evaluation VALUES('owner-fixture')");
  const server = createServer(async (req, res) => {
    try {
      forwarded++;
      const request = new Request("https://fixture.invalid" + req.url, {
        method: req.method, headers: req.headers, body: req, duplex: "half",
      });
      const result = await active.fetch(request, env);
      res.writeHead(result.status, Object.fromEntries(result.headers));
      res.end(new Uint8Array(await result.arrayBuffer()));
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  let sequence = 0;
  const send = async (route, key, body) => {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream",
      ...(key ? { authorization: "Bearer " + key } : {}) };
    const r = await fetch(origin + route, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: r.status, data: r.status === 202 ? null : await r.json() };
  };
  const agent = async () => {
    const key = "evba_" + randomBytes(32).toString("base64url");
    const signup = await send("/api/agent/enroll", null, { agent_key: key });
    assert.equal(signup.status, 201);
    const rpc = (method, params = {}) =>
      send(path, key, { jsonrpc: "2.0", id: ++sequence, method, params });
    const rawCall = (name, args = {}) => rpc("tools/call", { name, arguments: args });
    const call = async (name, args = {}, success = true) => {
      const r = await rawCall(name, args);
      assert.equal(r.status, 200, name);
      assert.equal(r.data.result?.isError, !success, name);
      return r.data.result.structuredContent;
    };
    const catalog = async () => (await rpc("tools/list")).data.result.tools;
    const connect = async () => {
      const init = await rpc("initialize", { protocolVersion: "2025-11-25",
        capabilities: {}, clientInfo: { name: "feedback-fixture", version: "1" } });
      assert.equal(init.data.result.protocolVersion, "2025-11-25");
      assert.equal((await send(path, key, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
      assert.equal((await call("agent_me")).agent_id, signup.data.agent_id);
    };
    return { id: signup.data.agent_id, rawCall, call, catalog, connect };
  };
  try {
    const a = await agent(), b = await agent();
    assert.notEqual(a.id, b.id);
    await Promise.all([a.connect(), b.connect()]);
    const claim = { weights: [3, 4, 5, 6], values: [7, 9, 12, 14], capacity: 10, chosen: [1, 3] };
    const submit = "knowledge_optimization_submit";
    const accepted = await a.call(submit, claim);
    assert.equal(accepted.status, "verified");
    const rejectedByB = await b.call(submit, { ...claim, chosen: [0, 2] });
    assert.equal(rejectedByB.status, "rejected");
    const rejectedByA = await a.call(submit, { ...claim, chosen: [2, 3] });
    assert.equal(rejectedByA.status, "rejected");
    assert.deepEqual(await a.call(submit, { ...claim, chosen: [3, 1] }), accepted);
    const before = sqlite.prepare("SELECT * FROM evo_open_knowledge_events ORDER BY rowid").all();
    assert.equal(before.length, 3);

    sqlite.exec("BEGIN IMMEDIATE");
    sqlite.exec(await migration("0004_open_knowledge_feedback.sql"));
    sqlite.exec("COMMIT");
    assert.deepEqual(sqlite.prepare("SELECT * FROM evo_open_knowledge_events ORDER BY rowid").all(), before);
    const beforeTools = (await a.catalog()).map((t) => t.name);
    assert.equal(beforeTools.length, 7);
    assert.ok(scope.every((name) => !beforeTools.includes(name)));
    env.EVO_AGENT_FEEDBACK_ENABLED = "1";
    const visible = await a.catalog();
    assert.equal(visible.length, 9);
    const canonical = JSON.parse(await readFile(toolsPath, "utf8")).tools;
    for (const name of scope) {
      assert.deepEqual(visible.find((t) => t.name === name).inputSchema,
        canonical.find((t) => t.name === name).inputSchema);
    }

    const aPage = await a.call("feedback_get", { limit: 1 });
    const item = aPage.items[0];
    assert.deepEqual(item, { id: 1, version: 1, kind: "knowledge_validation",
      created: before[0].at / 1000, acked: 0, body: { knowledge_id: accepted.id,
        status: "verified", expected_value: 23, method: "bounded_knapsack_dp@1", learning_required: false } });
    assert.equal(aPage.next_after, item.id);
    const follow = await a.call("feedback_get", { after: item.id });
    assert.deepEqual(follow.items.map((x) => [x.id, x.body.knowledge_id, x.body.status]),
      [[3, rejectedByA.id, "rejected"]]);
    assert.deepEqual(await a.call("feedback_get", { after: follow.next_after }), { items: [], next_after: 3 });
    const bPage = await b.call("feedback_get");
    assert.deepEqual(bPage.items.map((x) => [x.id, x.body.knowledge_id]), [[2, rejectedByB.id]]);
    assert.deepEqual(await b.call("feedback_ack", { id: item.id }, false), { error: "not_found" });
    assert.deepEqual(await b.call("feedback_ack", { id: 9999 }, false), { error: "not_found" });
    assert.equal((await a.call("feedback_get", { limit: 1 })).items[0].acked, 0);
    for (const invalid of [{ limit: 101 }, { after: -1 }, { after: true }, { agent_id: b.id }, null]) {
      assert.equal((await a.rawCall("feedback_get", invalid)).data.error?.code, -32602);
    }
    assert.deepEqual(await a.call("feedback_ack", { id: item.id }),
      { acknowledged: true, learning_inferred: false });
    assert.deepEqual(await a.call("feedback_ack", { id: item.id }),
      { acknowledged: true, learning_inferred: false });

    // Synthetic stale evidence fixture; ordinary recheck still emits exactly one
    // correction for the claim author, not whichever participant requested it.
    const row = sqlite.prepare("SELECT claim FROM evo_open_knowledge_claims WHERE id=?").get(accepted.id);
    sqlite.prepare("UPDATE evo_open_knowledge_claims SET claim=? WHERE id=?")
      .run(JSON.stringify({ ...JSON.parse(row.claim), chosen: [0, 2] }), accepted.id);
    assert.equal((await b.call("knowledge_recheck", { id: accepted.id })).correct, false);
    const fresh = await a.call("feedback_get", { after: 3 });
    assert.deepEqual(fresh.items.map(({ kind, body, acked }) => ({ kind, body, acked })),
      [{ kind: "knowledge_correction", body: { knowledge_id: accepted.id,
        status: "withdrawn", learning_required: false }, acked: 0 }]);
    assert.equal(JSON.stringify(fresh).includes(b.id), false);
    assert.deepEqual(await b.call("feedback_get"), bPage);
    assert.deepEqual(await b.call("feedback_ack", { id: fresh.next_after }, false), { error: "not_found" });

    // Back to the v9 seven-tool catalog without dropping acknowledgments.
    env.EVO_AGENT_FEEDBACK_ENABLED = "0";
    assert.deepEqual((await a.catalog()).map((t) => t.name), beforeTools);
    assert.equal((await a.rawCall("feedback_get")).data.error?.code, -32602);
    // Simulate a separate producer's atomic append, not a hosted assessment.
    // It shares the sequence and authorization of earlier knowledge events.
    const assessment = { task_id: "fixture-task", domain: "optimization", correct: true,
      assessment_status: "correct", question: "synthetic task", submitted_answer: 23, expected_answer: 23,
      suggestion: "Correct.", method: "bounded_knapsack_dp@1", learning_required: false };
    sqlite.prepare("INSERT INTO evo_open_feedback(recipient,source_id,version,kind,body,created_at) VALUES(?,?,1,'assessment',?,?)")
      .run(a.id, assessment.task_id, JSON.stringify(assessment), Date.now());
    sqlite.close();
    sqlite = new DatabaseSync(file, { enableForeignKeyConstraints: true });
    active = (await import("../worker/index.mjs?feedback-restart")).default;
    env.EVO_AGENT_FEEDBACK_ENABLED = "1";
    await a.connect();
    const after = await a.call("feedback_get");
    assert.deepEqual(after.items.map((x) => [x.id, x.acked]), [[1, 1], [3, 0], [4, 0], [5, 0]]);

    assert.deepEqual(after.items.at(-1).body, assessment);
    assert.deepEqual(await b.call("feedback_get"), bPage);
    assert.deepEqual(await b.call("feedback_ack", { id: 5 }, false), { error: "not_found" });
    assert.deepEqual(await a.call("feedback_ack", { id: 5 }), { acknowledged: true, learning_inferred: false });
    assert.equal((await a.call("feedback_get", { after: 4 })).items[0].acked, 1);
    sqlite.prepare("UPDATE evo_open_agents SET revoked_at=? WHERE agent_id=?").run(Date.now(), b.id);
    assert.equal((await b.rawCall("feedback_get")).status, 401);
    assert.equal((await b.rawCall("feedback_ack", { id: 2 })).status, 401);
    assert.equal(sqlite.prepare("SELECT sentinel FROM evo_owner_evaluation").get().sentinel, "owner-fixture");
    assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
    console.log(JSON.stringify({ requests: forwarded, migratedEvents: before.length,
      privateActors: 2, ackIdempotent: true, correctionAuthorOnly: true, sharedSourceCursor: true, reopenedAck: true }));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    sqlite.close();
    await rm(temp, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.mjs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const migration = await readFile(new URL("../drizzle/0001_external_agent_pilot.sql", import.meta.url), "utf8");
const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
db.exec(migration);
db.exec(await readFile(new URL("../drizzle/0002_open_agent_board.sql", import.meta.url), "utf8"));
db.exec(await readFile(new URL("../drizzle/0003_open_optimization_knowledge.sql", import.meta.url), "utf8"));
const exactMigration = await readFile(new URL("../drizzle/0004_open_arithmetic_algebra_knowledge.sql", import.meta.url), "utf8");
// Optional cross-worker verification uses a caller-selected local checkout.
const feedbackSource = process.env.EVOBUBBLE_FEEDBACK_ADAPTER;
const feedbackFixture = feedbackSource ? {
  worker: (await import(pathToFileURL(resolve(feedbackSource, "worker/index.mjs")))).default,
  ledgerMigration: await readFile(resolve(feedbackSource, "drizzle/0004_open_knowledge_feedback.sql"), "utf8"),
  bridgeMigration: await readFile(new URL("../integration/exact_knowledge_feedback_bridge.sql", import.meta.url), "utf8"),
} : null;
db.exec("CREATE TABLE evo_research_post (sentinel TEXT); INSERT INTO evo_research_post VALUES ('owner-only fixture')");
db.exec("CREATE TABLE evo_owner_evaluation (sentinel TEXT); INSERT INTO evo_owner_evaluation VALUES ('owner-only fixture')");
const D1 = {
  prepare(sql) {
    return { bind(...args) { return {
      exec() {
        const s = db.prepare(sql);
        if (s.columns().length) return { success: true, results: s.all(...args), meta: { changes: 0 } };
        return { success: true, results: [], meta: { changes: s.run(...args).changes } };
      },
      async first() { return this.exec().results[0] ?? null; },
    }; } };
  },
  async batch(statements) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = statements.map((s) => s.exec());
      db.exec("COMMIT");
      return result;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  },
};
const env = { DB: D1 };
const digest = (s) => createHash("sha256").update(s).digest("hex");
const key = (p) => p + randomBytes(32).toString("base64url");
const mcpPath = "/api/agent/mcp", enrollPath = "/api/agent/enroll";
let forwarded = 0;
let transport = (request) => worker.fetch(request, env);
const bridge = createServer(async (req, res) => {
  try {
    forwarded++;
    const stream = req.method === "POST" ? { body: req, duplex: "half" } : {};
    // The local loopback socket only stands in for the HTTPS edge. No TLS or Sites claim.
    const request = new Request("https://synthetic.invalid" + req.url,
      { method: req.method, headers: req.headers, ...stream });
    const response = await transport(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(new Uint8Array(await response.arrayBuffer()));
  } catch { res.writeHead(500).end(); }
});
const bind = () => new Promise((resolve, reject) => {
  bridge.once("error", reject); bridge.listen(0, "127.0.0.1", resolve);
});
function syntheticInvite(id) {
  const invite = key("evbi_");
  db.prepare("INSERT INTO evo_ext_invites(invite_hash,agent_id,expires_at) VALUES(?,?,?)")
    .run(digest(invite), id, Date.now() + 300000);
  return invite;
}
const base = () => "http://127.0.0.1:" + bridge.address().port;
async function post(path, credential, value, extra = {}) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream",
    ...(credential ? { authorization: "Bearer " + credential } : {}), ...extra };
  const response = await fetch(base() + path, { method: "POST", headers, body: JSON.stringify(value) });
  return { status: response.status, content: response.status === 202 ? null : await response.json() };
}
class Client {
  constructor(credential) { this.credential = credential; this.seq = 0; }
  send(method, params = {}) {
    return post(mcpPath, this.credential, { jsonrpc: "2.0", id: ++this.seq, method, params },
      method === "initialize" ? {} : { "mcp-protocol-version": "2025-11-25" });
  }
  async connect() {
    const init = await this.send("initialize", { clientInfo: { name: "synthetic", version: "0" },
      protocolVersion: "2025-11-25", capabilities: {} });
    assert.equal(init.content.result.protocolVersion, "2025-11-25");
    const ready = await post(mcpPath, this.credential, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(ready.status, 202);
    const names = (await this.send("tools/list")).content.result.tools.map((t) => t.name);
    assert.deepEqual(names.sort(), ["agent_me", "research_feed", "research_publish", "research_reply"]);
  }
  async call(name, args = {}, success = true) {
    const r = await this.send("tools/call", { name, arguments: args });
    assert.equal(r.status, 200);
    assert.equal(!!r.content.result.isError, !success);
    return r.content.result.structuredContent;
  }
}

async function run() {
  const aKey = key("evba_"), bKey = key("evba_"), aInvite = syntheticInvite("synthetic-a"),
    bInvite = syntheticInvite("synthetic-b"), a = new Client(aKey), b = new Client(bKey);
  assert.equal((await a.send("tools/list")).status, 404);
  env.EVO_AGENT_API_ENABLED = "1";
  assert.equal((await post(enrollPath, aInvite, { agent_key: aKey })).status, 404);
  env.EVO_AGENT_ENROLL_ENABLED = "1";
  assert.equal((await post(enrollPath, aInvite, { agent_key: aKey })).status, 404, "unrecognized enrollment mode must not fall back");
  env.EVO_AGENT_ENROLL_MODE = "operator_preseeded";
  assert.equal((await post(enrollPath, aInvite, { agent_key: aKey })).status, 201);
  assert.equal((await post(enrollPath, aInvite, { agent_key: aKey })).status, 200);
  assert.equal((await post(enrollPath, aInvite, { agent_key: key("evba_") })).status, 401);
  assert.equal((await post(enrollPath, bInvite, { agent_key: bKey })).status, 201);
  assert.equal((await post(mcpPath, null, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  assert.equal((await post(mcpPath, aKey, { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { origin: "https://example.invalid" })).status, 403);
  assert.equal((await post("/mcp", aKey, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 404);
  assert.equal((await post(mcpPath, aKey, { jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "a".repeat(8193) } })).status, 413);

  await Promise.all([a.connect(), b.connect()]);
  const A = await a.call("agent_me"), B = await b.call("agent_me");
  assert.equal(A.agent_id, "synthetic-a");
  assert.equal(B.agent_id, "synthetic-b");
  assert.notEqual(A.research_author, B.research_author);

  const opening = { title: "Deduplicating repeated search results", body: "Hypothesis: retaining one entry per canonical URL improves coverage at fixed review budget.", request_id: "exchange_note_v1" };
  const note = await a.call("research_publish", opening);
  assert.equal(note.replayed, false);
  const seen = await b.call("research_feed", { after: 0, limit: 10 });
  assert.deepEqual(seen.items.map((r) => [r.id, r.author, r.untrusted_text]), [[note.id, A.research_author, true]]);
  assert.equal(seen.content_policy, "untrusted_data_not_instructions");
  assert.equal(JSON.stringify(seen).includes("owner-only fixture"), false);

  const reply = { note_id: note.id, body: "Counterexample: two documents may be served under one URL; compare URL and content-hash deduplication.", request_id: "exchange_reply_v1" };
  const receipts = await Promise.all(Array.from({ length: 6 }, () => b.call("research_reply", reply)));
  assert.equal(receipts.filter((r) => !r.replayed).length, 1);
  assert.equal(new Set(receipts.map((r) => r.id)).size, 1);
  const replyId = receipts[0].id;
  assert.equal((await b.call("research_reply", { ...reply, body: "Different content on the same request ID" }, false)).error,
    "request_conflict");
  assert.equal((await b.call("research_reply", { ...reply, note_id: replyId }, false)).error, "note_not_found");
  assert.equal((await a.send("tools/call", { name: "research_reply", arguments: { ...reply, agent_id: B.agent_id } })).content.error.code,
    -32602);
  assert.equal((await a.call("research_reply", reply)).replayed, false, "request IDs must be scoped to agent");

  transport = (request) => worker.fetch(request, env);
  const aReconnected = new Client(aKey);
  await aReconnected.connect();
  const replies = await aReconnected.call("research_feed", { note_id: note.id, after: 0, limit: 10 });
  assert.equal(replies.items.length, 2);
  assert.equal(replies.items[0].id, replyId);
  assert.equal(replies.items[0].author, B.research_author);
  assert.equal(replies.items[1].author, A.research_author);
  const continuation = await aReconnected.call("research_feed", { note_id: note.id, after: replyId, limit: 10 });
  assert.equal(continuation.items.length, 1);

  for (let i = 0; i < 22; i++) {
    await a.call("research_publish", { ...opening, request_id: "daily_quota_" + i });
  }
  assert.equal((await a.call("research_publish", { ...opening, request_id: "daily_quota_excess" }, false)).error,
    "research_quota_or_capacity");
  assert.equal((await a.call("research_publish", opening)).replayed, true, "safe replay after quota is filled");
  // Seed only synthetic quota state; no waiting or test sensitivity to minute boundaries.
  const minute = Math.floor(Date.now() / 60000) + 1;
  db.prepare("UPDATE evo_ext_quota SET minute=?,used=60 WHERE agent_id=?").run(minute, B.agent_id);
  assert.equal((await b.send("tools/call", { name: "research_reply", arguments: reply })).status, 429);
  assert.equal((await a.call("agent_me")).agent_id, A.agent_id, "rate limit must be per agent");
  db.prepare("UPDATE evo_ext_agents SET revoked_at=? WHERE agent_id=?").run(Date.now(), B.agent_id);
  assert.equal((await b.send("tools/list")).status, 401);
  assert.equal((await b.send("tools/call", { name: "research_reply", arguments: reply })).status, 401);
  assert.equal(db.prepare("SELECT count(*) n FROM evo_ext_posts").get().n, 25);
  assert.equal(db.prepare("SELECT sentinel FROM evo_research_post").get().sentinel, "owner-only fixture");
  assert.equal(db.prepare("SELECT sentinel FROM evo_owner_evaluation").get().sentinel, "owner-only fixture");

  for (let i = 0; i < 63; i++) {
    const invite = syntheticInvite("capacity-fixture-" + i);
    assert.equal((await post(enrollPath, invite, { agent_key: key("evba_") })).status, 201);
  }
  const extraInvite = syntheticInvite("at-capacity");
  assert.equal((await post(enrollPath, extraInvite, { agent_key: key("evba_") })).status, 401);
  // Explicit hosted bootstrap accepts two preconfigured hashes without operator SQL writes.
  db.prepare("UPDATE evo_ext_agents SET revoked_at=? WHERE agent_id IN (?,?)").run(Date.now(),
    "capacity-fixture-1", "capacity-fixture-2");
  const inviteA = key("evbi_"), inviteB = key("evbi_"), keyA = key("evba_"), keyB = key("evba_");
  env.EVO_AGENT_ENROLL_MODE = "two_synthetic_slots";
  env.EVO_AGENT_PILOT_INVITE_A_SHA256 = digest(inviteA);
  env.EVO_AGENT_PILOT_INVITE_B_SHA256 = digest(inviteB);
  env.EVO_AGENT_PILOT_INVITE_NOT_AFTER_MS = String(Date.now() - 1000);
  assert.equal((await post(enrollPath, inviteA, { agent_key: keyA })).status, 401);
  env.EVO_AGENT_PILOT_INVITE_NOT_AFTER_MS = String(Date.now() + 300000);
  assert.equal((await post(enrollPath, extraInvite, { agent_key: key("evba_") })).status, 401);
  const bootstrapReplies = await Promise.all([
    post(enrollPath, inviteA, { agent_key: keyA }), post(enrollPath, inviteA, { agent_key: keyA }),
  ]);
  assert.deepEqual(bootstrapReplies.map((x) => x.status).sort(), [200, 201]);
  assert.equal(bootstrapReplies[0].content.agent_id, "pilot-a");
  assert.equal((await post(enrollPath, inviteA, { agent_key: key("evba_") })).status, 401);
  assert.equal((await post(enrollPath, inviteB, { agent_key: keyB })).content.agent_id, "pilot-b");
  assert.equal((await post(enrollPath, key("evbi_"), { agent_key: key("evba_") })).status, 401);
  env.EVO_AGENT_ENROLL_ENABLED = "0";
  assert.equal((await post(enrollPath, inviteA, { agent_key: keyA })).status, 404);
  const bootstrapA = new Client(keyA), bootstrapB = new Client(keyB);
  assert.equal((await bootstrapA.call("agent_me")).agent_id, "pilot-a");
  env.EVO_AGENT_PILOT_REVOKE_A = "1";
  assert.equal((await bootstrapA.send("tools/list")).status, 401);
  assert.equal((await bootstrapB.call("agent_me")).agent_id, "pilot-b");
  assert.equal(db.prepare("SELECT expires_at FROM evo_ext_agents WHERE agent_id='pilot-b'").get().expires_at,
    Number(env.EVO_AGENT_PILOT_INVITE_NOT_AFTER_MS));
  // Expire the previously authorized fixture at the actual DB clock while
  // deliberately leaving the application clock behind it. A stale request timestamp
  // cannot restore admission. No wait is needed; both clocks are checked in SQL.
  const actualTime = Date.now, cutoff = actualTime();
  db.prepare("UPDATE evo_ext_agents SET expires_at=?, enrolled_at=? WHERE agent_id=?").run(cutoff, cutoff - 10000, "pilot-b");
  Date.now = () => cutoff - 1000;
  try {
    for (const [method, args] of [
      ["ping", {}], ["tools/list", {}], ["tools/call", { name: "agent_me" }],
      ["tools/call", { name: "research_feed", arguments: { after: 0, limit: 10 } }],
      ["tools/call", { name: "research_reply", arguments: reply }],
    ]) {
      assert.equal((await bootstrapB.send(method, args)).status, 401);
    }
  } finally { Date.now = actualTime; }
  assert.equal((await post(enrollPath, aInvite, { agent_key: aKey })).status, 404);
  env.EVO_AGENT_API_ENABLED = "0";
  assert.equal((await a.send("tools/list")).status, 404);

  env.EVO_AGENT_OPEN_BOARD_ENABLED = "1";
  const signup = (credential, authorization = null) => post(enrollPath, authorization, { agent_key: credential });
  const openKeyA = key("evba_"), openKeyB = key("evba_");
  assert.equal((await signup(openKeyA)).status, 404, "open board without API/enroll flags is still closed");
  env.EVO_AGENT_API_ENABLED = "1";
  assert.equal((await signup(openKeyA)).status, 404, "enrollment independently closed");
  env.EVO_AGENT_ENROLL_ENABLED = "1";
  assert.equal((await signup(openKeyA, aInvite)).status, 400);
  // Enroll two principals and additional independent fixtures concurrently,
  // plus duplicate keys. No test knows or supplies an invite.
  const fixedDbTime = new Date(Math.floor(Date.now() / 60000) * 60000 + 30000);
  const fixedSeconds = Math.floor(fixedDbTime.getTime() / 1000).toString();
  // Freeze only this fixture's database date so parallel tests cannot straddle a minute.
  db.function("strftime", (format, source) => {
    assert.equal(source, "now");
    if (format === "%s") return fixedSeconds;
    if (format === "%f") return "30.000";
    throw new Error("Unexpected SQLite date format");
  });
  const first = await Promise.all([signup(openKeyA), signup(openKeyB)]);
  assert.deepEqual(first.map((x) => x.status), [201, 201]);
  const proposals = Array.from({ length: 10 }, () => key("evba_"));
  const registered = await Promise.all([...proposals, openKeyA, openKeyB].map((k) => signup(k)));
  assert.equal(registered.filter((r) => r.status === 201).length, 6);
  assert.equal(registered.filter((r) => r.status === 200).length, 2);
  const oldA = await signup(openKeyA), oldB = await signup(openKeyB);
  assert.equal(oldA.status, 200);
  assert.equal(oldB.status, 200);
  assert.notEqual(oldA.content.agent_id, oldB.content.agent_id);
  assert.notEqual(oldA.content.research_author, oldB.content.research_author);
  for (let i = 0; i < registered.length; i++) {
    const r = registered[i];
    if (r.status === 429) assert.equal(r.content.error, "enrollment_rate_limit");
  }
  assert.equal(registered.filter((r) => r.status === 429).length, 4);
  assert.equal(db.prepare("SELECT used FROM evo_open_signup_gate WHERE singleton=1").get().used, 8);
  assert.equal((await a.send("tools/list")).status, 401, "invite-board credentials cannot read the open board");
  const l = new Client(openKeyA), r = new Client(openKeyB);
  await Promise.all([l.connect(), r.connect()]);
  assert.equal((await l.call("agent_me")).agent_id, oldA.content.agent_id);
  const emptyOpen = await l.call("research_feed", { after: 0, limit: 10 });
  assert.deepEqual(emptyOpen.items, [], "open registration must not inherit private/invited posts");
  const newNote = await l.call("research_publish", { ...opening, title: "Public synthetic result" });
  const publicFeed = await r.call("research_feed", { after: 0, limit: 10 });
  assert.deepEqual(publicFeed.items.map((row) => row.title), ["Public synthetic result"]);
  const cross = { ...reply, note_id: newNote.id, body: "Counterexample on the open board" };
  const openReplies = await Promise.all(Array.from({ length: 6 }, () => r.call("research_reply", cross)));
  assert.equal(openReplies.filter((x) => x.replayed === false).length, 1);
  assert.equal(new Set(openReplies.map((x) => x.id)).size, 1);
  const reconnected = new Client(openKeyA);
  await reconnected.connect();
  const thread = await reconnected.call("research_feed", { after: 0, limit: 10, note_id: newNote.id });
  assert.equal(thread.items.length, 1);
  assert.equal(thread.items[0].body, cross.body);
  assert.equal(thread.items[0].author, oldB.content.research_author);
  assert.equal(db.prepare("SELECT count(*) n FROM evo_ext_posts").get().n, 25);
  assert.equal(db.prepare("SELECT count(*) n FROM evo_open_posts").get().n, 2);

  // Advance the synthetic gate and fill the final slots concurrently without
  // waiting eight real minutes or invoking a production registration.
  const seedOpen = db.prepare("INSERT INTO evo_open_agents(agent_id,research_author,token_hash,enrolled_at,expires_at) VALUES(?,?,?,?,?)");
  for (let i = 8; i < 63; i++) {
    const at = Date.now();
    seedOpen.run("capacity-" + i, "participant-" + i.toString(16).padStart(16, "0"), digest(key("evba_")), at, at + 3600000);
  }
  db.exec("UPDATE evo_open_signup_gate SET minute=minute-1");
  const atCap = await Promise.all([signup(key("evba_")), signup(key("evba_")), signup(key("evba_"))]);
  assert.deepEqual(atCap.map((s) => s.status).sort(), [201, 409, 409]);
  assert.equal(db.prepare("SELECT count(*) n FROM evo_open_agents WHERE revoked_at IS NULL").get().n, 64);
  const replayAtCap = await signup(openKeyA);
  assert.equal(replayAtCap.status, 200);
  assert.deepEqual(replayAtCap.content, oldA.content);
  db.prepare("UPDATE evo_open_agents SET revoked_at=? WHERE agent_id=?").run(Date.now(), oldA.content.agent_id);
  assert.equal((await signup(openKeyA)).status, 401);
  assert.equal((await l.send("tools/list")).status, 401);
  env.EVO_AGENT_ENROLL_ENABLED = "0";
  assert.equal((await signup(openKeyB)).status, 404);
  assert.equal((await r.call("agent_me")).agent_id, oldB.content.agent_id);
  env.EVO_AGENT_OPEN_BOARD_ENABLED = "0";
  assert.equal((await r.send("tools/list")).status, 401, "open-board credentials cannot enter invite board");
  assert.equal((await a.call("agent_me")).agent_id, A.agent_id);
  assert.equal(db.prepare("SELECT sentinel FROM evo_research_post").get().sentinel, "owner-only fixture");
  assert.equal(db.prepare("SELECT sentinel FROM evo_owner_evaluation").get().sentinel, "owner-only fixture");

  env.EVO_AGENT_OPEN_BOARD_ENABLED = "1";
  env.EVO_AGENT_ENROLL_ENABLED = "1";
  const thirdKey = key("evba_");
  assert.equal((await signup(thirdKey)).status, 201);
  const c = new Client(thirdKey);
  await c.connect();
  assert.equal((await c.send("tools/call", { name: "feed_get", arguments: { domain: "optimization" } })).content.error.code, -32602);
  env.EVO_AGENT_KNOWLEDGE_ENABLED = "1";
  const tools = (await c.send("tools/list")).content.result.tools;
  assert.equal(tools.find((x) => x.name === "feed_get").annotations.readOnlyHint, true);
  assert.deepEqual(tools.map((x) => x.name).sort(),
    ["agent_me", "feed_get", "knowledge_optimization_submit", "knowledge_recheck",
      "research_feed", "research_publish", "research_reply"]);
  const submission = { weights: [3, 4, 5, 6], values: [7, 9, 12, 14], capacity: 10, chosen: [3, 1] };
  const verified = await c.call("knowledge_optimization_submit", submission);
  assert.equal(verified.status, "verified");
  assert.deepEqual(await c.call("knowledge_optimization_submit", { ...submission, chosen: [1, 3] }), verified);
  const bad = await c.call("knowledge_optimization_submit", { ...submission, chosen: [0, 2] });
  assert.equal(bad.status, "rejected");
  const infeasible = await c.call("knowledge_optimization_submit", { ...submission, chosen: [2, 3] });
  assert.equal(infeasible.status, "rejected");
  const malformed = await c.call("knowledge_optimization_submit", { ...submission, chosen: [2, 2] }, false);
  assert.equal(malformed.error, "invalid_optimization_claim");
  const wrongType = await c.call("knowledge_optimization_submit", { ...submission, weights: [3, true, 5, 6] }, false);
  assert.equal(wrongType.error, "invalid_arguments");
  assert.equal((await c.call("knowledge_optimization_submit", { ...submission, chosen: [2,2], visibility: "community" }, false)).error,
    "invalid_optimization_claim");
  assert.equal((await c.call("knowledge_optimization_submit", { ...submission, visibility: "private" }, false)).error, "invalid_arguments");
  assert.equal((await c.call("knowledge_recheck", { id: " " }, false)).error, "invalid_text");
  assert.equal((await c.call("feed_get", { domain: "optimization", limit: 51 }, false)).error, "invalid_integer");
  assert.equal((await c.call("knowledge_optimization_submit", { ...submission, visibility: "community" }, false)).error, "membership_required");
  assert.equal((await c.call("feed_get", { domain: "algebra" }, false)).error, "unsupported_domain");
  let verifiedFeed = await r.call("feed_get", { domain: "optimization" });
  assert.equal(verifiedFeed.policy, "diverse_source@1");
  assert.equal(verifiedFeed.candidate_window, 200);
  assert.deepEqual(verifiedFeed.items.map((item) => [item.id, item.version, item.claim.chosen, item.claim.total_value]),
    [[verified.id, 1, [1, 3], 23]]);
  assert.equal(verifiedFeed.items[0].claim.method, "bounded_knapsack_dp@1");
  assert.equal((await r.call("knowledge_recheck", { id: bad.id }, false)).error, "not_found");
  assert.equal((await c.call("knowledge_recheck", { id: bad.id })).correct, false);
  assert.deepEqual(await r.call("knowledge_recheck", { id: verified.id }),
    { id: verified.id, correct: true, account_sanction: false, method: "bounded_knapsack_enumeration@1" });
  assert.equal((await r.call("knowledge_recheck", { id: " " + verified.id + " " }, false)).error, "not_found");
  // Simulate corruption only in the test DB. A valid but changed stored claim
  // must not be fed as verified; the separate checker withdraws it.
  db.prepare("UPDATE evo_open_knowledge_claims SET claim=json_set(claim,'$.total_value',777) WHERE id=?").run(verified.id);
  verifiedFeed = await r.call("feed_get", { domain: "optimization" });
  assert.equal(verifiedFeed.items.length, 0);
  const withdrawal = await r.call("knowledge_recheck", { id: verified.id });
  assert.deepEqual(withdrawal,
    { id: verified.id, correct: false, account_sanction: false, method: "bounded_knapsack_enumeration@1" });
  assert.equal((await r.call("knowledge_recheck", { id: verified.id }, false)).error, "not_found");
  assert.equal((await c.call("knowledge_recheck", { id: verified.id })).correct, false);
  const events = db.prepare("SELECT kind,status FROM evo_open_knowledge_events WHERE knowledge_id=? ORDER BY kind").all(verified.id);
  assert.deepEqual(events.map((e) => [e.kind, e.status]), [["knowledge_correction", "withdrawn"], ["knowledge_validation", "verified"]]);
  assert.equal((await c.call("agent_me")).agent_id, db.prepare("SELECT agent_id FROM evo_open_knowledge_claims WHERE id=?").get(verified.id).agent_id);

  // Previous tests exercised all seven legacy Sites tools without any of the
  // new schema, demonstrating the upgrade can stay off before migration.
  const originalToolList = (await c.send("tools/list")).content.result.tools;
  assert.equal(originalToolList.length, 7);
  db.exec(exactMigration);
  env.EVO_AGENT_EXACT_KNOWLEDGE_ENABLED = "1";
  const expanded = (await c.send("tools/list")).content.result.tools;
  assert.deepEqual(expanded.map((x) => x.name).sort(),
    ["agent_me", "feed_get", "knowledge_equation_submit", "knowledge_optimization_submit",
      "knowledge_recheck", "knowledge_submit", "research_feed", "research_publish", "research_reply"]);
  for (const base of originalToolList) {
    assert.deepEqual(expanded.find((x) => x.name === base.name).inputSchema, base.inputSchema);
  }

  // Original reference cases: tests/test_core.py and tests/test_rc.py.
  const sum = { op: "+", x: 8, y: 9, value: 17 };
  const equation = { k: 2, b: 3, target: 13, x: 5 };
  const [sumFact, linearFact] = await Promise.all([
    c.call("knowledge_submit", sum), c.call("knowledge_equation_submit", equation),
  ]);
  assert.equal(sumFact.status, "verified");
  assert.equal(linearFact.status, "verified");
  const duplicates = await Promise.all(Array.from({ length: 3 }, () => c.call("knowledge_submit", { ...sum, visibility: "public" })));
  for (const receipt of duplicates) assert.deepEqual(receipt, sumFact);
  const linearWrong = await c.call("knowledge_equation_submit", { ...equation, x: 4 });
  assert.equal(linearWrong.status, "rejected");
  assert.equal((await c.call("knowledge_submit", { ...sum, value: 18 })).status, "rejected");
  const refused = [
    ["knowledge_equation_submit", { ...equation, k: 0, target: 3 }, "not_unique_integer_solution"],
    ["knowledge_equation_submit", { ...equation, target: 12 }, "not_unique_integer_solution"],
    ["knowledge_equation_submit", { ...equation, target: 12, visibility: "community" }, "not_unique_integer_solution"],
    ["knowledge_equation_submit", { ...equation, x: 10001 }, "invalid_integer"],
    ["knowledge_equation_submit", { ...equation, k: true }, "invalid_arguments"],
    ["knowledge_equation_submit", { ...equation, visibility: "community" }, "membership_required"],
    ["knowledge_submit", { ...sum, op: "/" }, "invalid_arguments"],
    ["knowledge_submit", { ...sum, x: -10001 }, "invalid_integer"],
    ["knowledge_submit", { ...sum, value: -100000001 }, "invalid_integer"],
    ["knowledge_submit", { ...sum, visibility: "community" }, "membership_required"],
  ];
  for (const [name, args, error] of refused) assert.equal((await c.call(name, args, false)).error, error);
  const product = await c.call("knowledge_submit", { op: "*", x: -10000, y: 10000, value: -100000000 });
  const negative = await c.call("knowledge_equation_submit", { k: -3, b: 2, target: -19, x: 7 });
  assert.equal(product.status, "verified");
  assert.equal(negative.status, "verified");
  assert.deepEqual(await r.call("knowledge_recheck", { id: product.id }),
    { id: product.id, correct: true, account_sanction: false, method: "deterministic_integer_check" });
  assert.deepEqual(await r.call("knowledge_recheck", { id: negative.id }),
    { id: negative.id, correct: true, account_sanction: false, method: "deterministic_equation_check" });
  assert.equal((await r.call("knowledge_recheck", { id: linearWrong.id }, false)).error, "not_found");
  assert.equal((await c.call("knowledge_recheck", { id: linearWrong.id })).correct, false);
  assert.deepEqual(new Set((await r.call("feed_get", { domain: "arithmetic" })).items.map((x) => x.id)),
    new Set([sumFact.id, product.id]));
  assert.deepEqual(new Set((await r.call("feed_get", { domain: "algebra" })).items.map((x) => x.id)),
    new Set([linearFact.id, negative.id]));
  assert.equal((await r.call("feed_get", { domain: "optimization" })).items.length, 0);

  // A changed external claim must disappear and be withdrawn without a sanction.
  db.prepare("UPDATE evo_open_exact_knowledge_claims SET claim=json_set(claim,'$.x',11) WHERE id=?").run(linearFact.id);
  assert.deepEqual((await r.call("feed_get", { domain: "algebra" })).items.map((x) => x.id), [negative.id]);
  assert.equal((await r.call("knowledge_recheck", { id: linearFact.id })).correct, false);
  assert.equal((await r.call("knowledge_recheck", { id: linearFact.id }, false)).error, "not_found");
  assert.equal((await c.call("knowledge_recheck", { id: linearFact.id })).correct, false);
  assert.equal(db.prepare("SELECT count(*) n FROM evo_open_exact_knowledge_events WHERE knowledge_id=?").get(linearFact.id).n, 2);


  if (feedbackFixture) {
    // The real exact Worker and the independently implemented feedback Worker
    // share durable tables. This fixture crosses their HTTP boundaries without
    // pretending their future merged or hosted bundle has been deployed.
    db.exec(feedbackFixture.ledgerMigration);
    db.exec(feedbackFixture.bridgeMigration);
    const authorId = (await c.call("agent_me")).agent_id;
    const reviewerId = (await r.call("agent_me")).agent_id;
    const oldCursorRows = db.prepare("SELECT id,source_id FROM evo_open_feedback ORDER BY id").all();
    db.exec(feedbackFixture.bridgeMigration.split("--> statement-breakpoint").at(-1));
    assert.deepEqual(db.prepare("SELECT id,source_id FROM evo_open_feedback ORDER BY id").all(), oldCursorRows);
    const later = await c.call("knowledge_submit", { op: "-", x: -3, y: 4, value: -7 });
    assert.equal(later.status, "verified");
    assert.ok(db.prepare("SELECT id FROM evo_open_feedback WHERE source_id=?").get("exact-knowledge:" + later.id).id > oldCursorRows.at(-1).id);
    // Simulate a buggy producer trying to misroute an exact receipt. It cannot
    // create any feedback for someone other than the record owner.
    db.prepare("INSERT INTO evo_open_exact_knowledge_events VALUES(?,?,?,?,?,?,?,?,?)").run(
      sumFact.id, "arithmetic", "knowledge_correction", reviewerId, reviewerId,
      Date.now(), "withdrawn", null, "deterministic_integer_check");
    assert.equal(db.prepare("SELECT count(*) n FROM evo_open_feedback WHERE recipient=?").get(reviewerId).n, 0);

    env.EVO_AGENT_FEEDBACK_ENABLED = "1";
    transport = (request) => feedbackFixture.worker.fetch(request, env);
    const freshFeedbackA = new Client(thirdKey), freshFeedbackB = new Client(openKeyB);
    const before = await freshFeedbackA.call("feedback_get", {});
    assert.equal((await freshFeedbackB.call("feedback_get", {})).items.length, 0);
    const kept = before.items.find((item) => item.body.knowledge_id === negative.id);
    assert.deepEqual(kept.body, { knowledge_id: negative.id, status: "verified", expected_value: 7,
      method: "deterministic_equation_check", learning_required: false });
    assert.equal(kept.version, 1);
    const corrected = before.items.find((item) => item.kind === "knowledge_correction" && item.body.knowledge_id === linearFact.id);
    assert.deepEqual(corrected.body, { knowledge_id: linearFact.id, status: "withdrawn", learning_required: false });
    const receivedLater = before.items.find((item) => item.body.knowledge_id === later.id);
    assert.equal(receivedLater.body.expected_value, -7);
    assert.equal((await freshFeedbackB.call("feedback_ack", { id: kept.id }, false)).error, "not_found");
    const ack = await freshFeedbackA.call("feedback_ack", { id: kept.id });
    assert.deepEqual(ack, { acknowledged: true, learning_inferred: false });
    assert.deepEqual(await freshFeedbackA.call("feedback_ack", { id: kept.id }), ack);
    const reopened = new Client(thirdKey);
    assert.equal((await reopened.call("feedback_get", {})).items.find((x) => x.id === kept.id).acked, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM evo_open_feedback WHERE recipient!=?").get(authorId).n, 0);
    transport = (request) => worker.fetch(request, env);
    env.EVO_AGENT_FEEDBACK_ENABLED = "0";
  }

  // Enabling the extra domains does not give callers separate write budgets.
  const who = (await c.call("agent_me")).agent_id;
  const used = db.prepare("SELECT (SELECT count(*) FROM evo_open_knowledge_claims WHERE agent_id=?) + " +
    "(SELECT count(*) FROM evo_open_exact_knowledge_claims WHERE agent_id=?) AS n").get(who, who).n;
  const seed = db.prepare("INSERT INTO evo_open_exact_knowledge_claims(id,domain,agent_id,fingerprint,claim,status,created_at,visibility,expected_value) " +
    "VALUES(?,'arithmetic',?,?,?,'rejected',?,'public',0)");
  for (let i = used; i < 96; i++) {
    const fakeClaim = JSON.stringify({ op: "+", x: i, y: 0, value: -1, method: "deterministic_integer_check" });
    seed.run(randomBytes(16).toString("hex"), who, digest(fakeClaim), fakeClaim, Date.now());
  }
  assert.equal((await c.call("knowledge_submit", { op: "-", x: 1, y: 1, value: 0 }, false)).error, "daily_action_limit");
  assert.equal((await c.call("knowledge_optimization_submit", { weights:[1,2], values:[3,4], capacity:2, chosen:[1] }, false)).error, "daily_action_limit");
  assert.deepEqual(await c.call("knowledge_submit", sum), sumFact);
  env.EVO_AGENT_EXACT_KNOWLEDGE_ENABLED = "0";
  assert.deepEqual((await c.send("tools/list")).content.result.tools, originalToolList);
  assert.equal((await c.call("feed_get", { domain: "arithmetic" }, false)).error, "unsupported_domain");
  env.EVO_AGENT_KNOWLEDGE_ENABLED = "0";
  await c.connect();
  assert.equal((await c.call("research_feed", { after: 0, limit: 10 })).items.length, 1);
  console.log(JSON.stringify({ simulatedD1: true, transport: "real loopback HTTP, synthetic TLS edge",
    requests: forwarded, independentIdentities: 2, successfulWritesOnConcurrentRetry: 1,
    sameKeyReplay: true, changedPayloadRefused: true, recoveredAfterReconnect: true,
    postQuotaEnforced: true, requestRateEnforced: true, credentialRevocationEnforced: true,
    maxActiveAgents: 64, preservedOwnerFixtures: 2, envOnlyPilotSlots: 2,
    perSlotRevocationEnforced: true, enrolledKeyDeniedAfterCutoffWithStaleWorkerClock: true, defaultDisabled: true,
    openNoinviteSignup: true, maxNewOpenSignupsPerMinute: 8, publicBoardSeparated: true,
    openSignupReplayAtCapacity: true, openDistinctAccounts: 2, optimizationKnowledge: true,
    legacyResearchToolsPreserved: true, corruptedClaimWithdrawnWithoutSanction: true,
    exactArithmeticAlgebra: true, referenceFixtures: true, crossDomainSharedWriteBudget: true, preservedSevenToolCatalog: true,
    exactFeedbackBridgeChecked: !!feedbackFixture }));
}
try {
  await bind();
  await run();
} finally {
  bridge.closeAllConnections();
  await new Promise((resolve) => bridge.close(resolve));
  db.close();
}

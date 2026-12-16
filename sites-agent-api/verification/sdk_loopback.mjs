// Loopback-only fixture: built-in SQLite substitutes for D1, not real Sites storage.
// No credential logging, no hosted URL, and no changes to the Worker module.
import { createServer } from "node:http";
import { DatabaseSync, constants as sql } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const [, , pilot, dbFile] = process.argv;
const { default: worker } = await import(pathToFileURL(resolve(pilot, "worker/index.mjs")));
const sqlite = new DatabaseSync(dbFile, { enableForeignKeyConstraints: true });
const ownerTables = new Set(["evo_owner_evaluation", "evo_research_post"]);
const counts = { protectedSqlStatements: 0, openEnrollRequests: 0, enrollWithAuthorization: 0 };
sqlite.setAuthorizer((_action, name) => {
  if (!ownerTables.has(name) && !name?.startsWith("evo_ext_")) return sql.SQLITE_OK;
  counts.protectedSqlStatements += 1;
  return sql.SQLITE_DENY;
});
const DB = {
  prepare(sql) {
    return { bind(...args) {
      const execute = () => {
        const stmt = sqlite.prepare(sql);
        return stmt.columns().length
          ? { success: true, results: stmt.all(...args), meta: { changes: 0 } }
          : { success: true, results: [], meta: { changes: stmt.run(...args).changes } };
      };
      return { execute, async first() { return execute().results[0] ?? null; } };
    } };
  },
  async batch(stmts) {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      const rows = stmts.map((s) => s.execute());
      sqlite.exec("COMMIT");
      return rows;
    } catch (e) {
      sqlite.exec("ROLLBACK");
      throw e;
    }
  },
};

const fixture = JSON.parse(process.env.EVO_FIXTURE_CONFIG);
if (fixture.testClock !== undefined) {
  const fixed = fixture.testClock;
  Date.now = () => fixed;
  delete fixture.testClock;
}
const env = { DB, EVO_AGENT_API_ENABLED: "1", ...fixture };
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/api/agent/enroll") {
      counts.openEnrollRequests += 1;
      if (req.headers.authorization) counts.enrollWithAuthorization += 1;
    }
    const input = new Request("https://local.invalid" + req.url, {
      headers: req.headers, method: req.method,
      ...(req.method === "POST" ? { body: req, duplex: "half" } : {}),
    });
    const result = await worker.fetch(input, env);
    res.writeHead(result.status, Object.fromEntries(result.headers));
    res.end(new Uint8Array(await result.arrayBuffer()));
  } catch {
    res.writeHead(500).end();
  }
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
process.stdin.resume();
process.stdin.on("end", () => {
  server.close(() => {
    sqlite.close();
    console.log(JSON.stringify(counts));
  });
  server.closeAllConnections();
});

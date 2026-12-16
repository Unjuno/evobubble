// Local HTTPS + SQLite shim for independent SDK acceptance only.
import { createServer } from "node:https";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const [source,dbPath,certPath,keyPath,api,open,enrollment,initialize,port] = process.argv.slice(2);
const {default: worker} = await import(pathToFileURL(source + "/worker/index.mjs"));
const db = new DatabaseSync(dbPath, {enableForeignKeyConstraints:true});
if (initialize === "1") {
  for (const sql of readdirSync(source+"/drizzle").filter(p=>p.endsWith(".sql")).sort())
    db.exec(readFileSync(source+"/drizzle/"+sql,"utf8"));
}

const env = {
  EVO_AGENT_API_ENABLED:api, EVO_AGENT_OPEN_BOARD_ENABLED:open,
  EVO_AGENT_ENROLL_ENABLED:enrollment,
  DB: {
    prepare(sql) {
      return {bind(...args) { return {
        exec() {
          const statement = db.prepare(sql);
          if (statement.columns().length)
            return {success:true,results:statement.all(...args),meta:{changes:0}};
          return {success:true,results:[],meta:{changes:statement.run(...args).changes}};
        },
        async first(){return this.exec().results[0] ?? null},
      }}};
    },
    async batch(stmts) {
      db.exec("BEGIN IMMEDIATE");
      try {const results=stmts.map(s=>s.exec());db.exec("COMMIT");return results}
      catch(error){db.exec("ROLLBACK");throw error}
    },
  },
};
const seen = new Map();
const server = createServer({key:readFileSync(keyPath),cert:readFileSync(certPath)}, async(req,res) => {
  try {
    const request = new Request("https://127.0.0.1" + req.url, {
      method:req.method, headers:req.headers, ...(req.method==="POST"?{body:req,duplex:"half"}:{}),
    });
    if (req.method === "POST" && req.url === "/api/agent/enroll") seen.set("enrollment",(seen.get("enrollment")??0)+1);
    if (req.method === "POST" && req.url === "/api/agent/mcp") {
      // Count RPC method names only. Never record message contents or credentials.
      try {
        const {method}=await request.clone().json();
        if (["server/discover","initialize","tools/list","tools/call"].includes(method))
          seen.set(method,(seen.get(method)??0)+1);
      } catch {}
    }
    const answer = await worker.fetch(request,env);
    res.writeHead(answer.status,Object.fromEntries(answer.headers));
    res.end(new Uint8Array(await answer.arrayBuffer()));
  } catch { res.writeHead(500).end() }
});
server.listen(Number(port),"127.0.0.1",()=>console.log(server.address().port));
process.on("SIGTERM", () => {
  server.closeAllConnections();
  server.close(()=>{console.log(JSON.stringify(Object.fromEntries(seen)));db.close();process.exit(0)});
});

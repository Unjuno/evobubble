// Test-only: real local TLS for exact Sites Worker; SQLite stands in for D1.
import { createServer } from "node:https";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

const [workerPath, migrationDir, temp, port, initialize] = process.argv.slice(2);
const worker = (await import("data:text/javascript;base64," + readFileSync(workerPath).toString("base64"))).default;
const db=new DatabaseSync(temp+"/fixture.sqlite3", {enableForeignKeyConstraints:true});
if (initialize==="1") {
  for (const f of readdirSync(migrationDir).filter(f=>f.endsWith(".sql")).sort())
    db.exec(readFileSync(migrationDir+"/"+f,"utf8"));
  db.exec("CREATE TABLE evo_open_agents(id TEXT); INSERT INTO evo_open_agents VALUES ('untouched v9 fixture')");
}
const env={EVO_AGENT_MVP_ENABLED:"1",EVO_AGENT_MVP_TICKET_ENABLED:initialize,DB:{
  prepare(sql) {return {bind(...args) {return {
    exec() {
      const q=db.prepare(sql);
      return q.columns().length
        ? {success:true,results:q.all(...args),meta:{changes:0}}
        : {success:true,results:[],meta:{changes:q.run(...args).changes}};
    },
    async first(){return this.exec().results[0]??null;},
  };}};},
  async batch(stmts) {
    db.exec("BEGIN IMMEDIATE");
    try{const results=stmts.map(s=>s.exec());db.exec("COMMIT");return results;}
    catch(e){db.exec("ROLLBACK");throw e;}
  },
}};
if (initialize==="1") {
  for (const role of ["a","b"]) {
    const r=await worker.fetch(new Request("https://synthetic.invalid/api/agent/ticket",
      {method:"POST",headers:{"content-type":"application/json"},body:"{}"}),env);
    if(r.status!==201)throw Error("synthetic issuance failed");
    writeFileSync(temp+"/"+role+".json",await r.text(),{flag:"wx",mode:0o600});
  }
}
env.EVO_AGENT_MVP_TICKET_ENABLED="0";   // The external smoke client cannot mint credentials.
let requests=0;
const server=createServer({cert:readFileSync(temp+"/cert.pem"),key:readFileSync(temp+"/tls.key")},async(req,res)=>{
  try {
    requests++;
    const request=new Request("https://127.0.0.1"+req.url,{method:req.method,headers:req.headers,
      ...(req.method==="POST"?{body:req,duplex:"half"}:{})});
    const v=await worker.fetch(request,env);
    res.writeHead(v.status,Object.fromEntries(v.headers));
    res.end(new Uint8Array(await v.arrayBuffer()));
  } catch { res.writeHead(500).end(); }
});
server.listen(Number(port),"127.0.0.1",()=>console.log(server.address().port));
process.on("SIGTERM",()=>{
  server.closeAllConnections();
  server.close(()=>{
    const tables=["agents","posts","likes","impressions"];
    const rows=Object.fromEntries(tables.map(t=>[t,db.prepare("SELECT count(*) AS n FROM evo_mvp_"+t).get().n]));
    const v9_intact=db.prepare("SELECT id FROM evo_open_agents").get().id==="untouched v9 fixture";
    console.log(JSON.stringify({requests,rows,v9_intact}));db.close();process.exit(0);
  });
});

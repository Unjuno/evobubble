import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { mvpAuth } from "./ticket-auth.mjs";

const {mvpIssueTicket,mvpTokenHash,mvpAllowedCte,mvpCharge,mvpActive}=mvpAuth;
const sql=await readFile(new URL("./0004_mvp_ticket_auth.sql",import.meta.url),"utf8");
const hash=(s)=>createHash("sha256").update(s).digest("hex");
const pfx="https://synthetic.invalid/api/agent/";
function fixture() {
  const db=new DatabaseSync(":memory:",{enableForeignKeyConstraints:true});
  db.exec(sql);
  // Legacy and owner markers may never be exposed, accepted, or altered by this new authority.
  db.exec("CREATE TABLE evo_open_agents(agent_id TEXT PRIMARY KEY, token_hash TEXT); CREATE TABLE evo_research_post(s TEXT); INSERT INTO evo_research_post VALUES('owner only')");
  const previous="evba_"+randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO evo_open_agents VALUES(?,?)").run("v9-only",hash(previous));
  const D1={
    prepare(q) {return {bind(...args) {return {
      exec() {
        const s=db.prepare(q);
        return s.columns().length
          ? {success:true,results:s.all(...args),meta:{changes:0}}
          : {success:true,results:[],meta:{changes:s.run(...args).changes}};
      },
      async first(){return this.exec().results[0]??null;},
    };}};},
    async batch(list) {
      db.exec("BEGIN IMMEDIATE");
      try{const result=list.map((q)=>q.exec());db.exec("COMMIT");return result;}
      catch(e){db.exec("ROLLBACK");throw e;}
    },
  };
  const env={DB:D1,EVO_AGENT_MVP_ENABLED:"1",EVO_AGENT_MVP_TICKET_ENABLED:"1"};
  const ticket=(body="{}",extra={},url=pfx+"ticket",method="POST")=>mvpIssueTicket(new Request(url,
    {method,headers:{"content-type":"application/json",...extra},...(method==="POST" ? {body} : {})}),env);
  const principal=async(key,probeNow=Date.now())=>{
    const req=new Request(pfx+"mcp",{headers:key?{Authorization:"Bearer "+key}:{}});
    const digest=await mvpTokenHash(req);
    if(!digest)return {status:401};
    const permit=randomUUID();
    const [charged, actor]=await D1.batch([mvpCharge(D1,digest,probeNow,permit),
      D1.prepare(mvpAllowedCte+"SELECT * FROM allowed").bind(digest,probeNow,permit)]);
    const who=actor.results[0];
    if(!who)return {status:await mvpActive(D1,digest,probeNow)?429:401};
    assert.equal(charged.results.length,1);
    return {status:200,who,digest,permit};
  };
  return {db,D1,env,ticket,principal,previous};
}

test("two server-issued tickets map to distinct authorised principals; plaintext is not retained",async(t)=>{
  const f=fixture();t.after(()=>f.db.close());
  const {db,D1,ticket,principal,previous}=f;
  assert.equal((await principal()).status,401);
  assert.equal((await principal(previous)).status,401);
  const result=await Promise.all([ticket(),ticket()]);
  assert.deepEqual(result.map((r)=>r.status),[201,201]);
  assert.ok(result.every((r)=>r.headers.get("cache-control")==="no-store"));
  const [a,b]=await Promise.all(result.map((r)=>r.json()));
  for(const r of [a,b]) {
    assert.deepEqual(Object.keys(r).sort(),["agent_id","expires_at","research_author","ticket","token_type"]);
    assert.ok(/^evm_[A-Za-z0-9_-]{43}$/.test(r.ticket));
    assert.equal(r.token_type,"Bearer");
    assert.ok(r.expires_at>Date.now() && r.expires_at<=Date.now()+30*86400000);
  }
  assert.notEqual(a.ticket,b.ticket);
  assert.notEqual(a.agent_id,b.agent_id);
  assert.notEqual(a.research_author,b.research_author);
  const [ma,mb]=await Promise.all([principal(a.ticket),principal(b.ticket)]);
  assert.equal(ma.status,200); assert.equal(mb.status,200);
  assert.deepEqual({...ma.who},{agent_id:a.agent_id,research_author:a.research_author,expires_at:a.expires_at});
  assert.deepEqual({...mb.who},{agent_id:b.agent_id,research_author:b.research_author,expires_at:b.expires_at});
  assert.equal(await D1.prepare(mvpAllowedCte+"SELECT * FROM allowed").bind(ma.digest,Date.now(),mb.permit).first(),null);
  const rows=db.prepare("SELECT * FROM evo_mvp_agents").all();
  assert.equal(rows.length,2);
  for(const r of [a,b]) {
    const row=rows.find((item)=>item.agent_id===r.agent_id);
    assert.equal(row.token_hash,hash(r.ticket));
    assert.ok(!JSON.stringify(rows).includes(r.ticket));
  }
  assert.equal(db.prepare("SELECT agent_id FROM evo_open_agents").get().agent_id,"v9-only");
  assert.equal(db.prepare("SELECT s FROM evo_research_post").get().s,"owner only");
});

test("default closed; issuance never accepts user keys, insecure origins, or oversized bodies",async(t)=>{
  const f=fixture();t.after(()=>f.db.close());
  const {db,env,ticket}=f;
  delete env.EVO_AGENT_MVP_TICKET_ENABLED;
  assert.equal((await ticket()).status,404);
  env.EVO_AGENT_MVP_TICKET_ENABLED="1";
  delete env.EVO_AGENT_MVP_ENABLED;
  assert.equal((await ticket()).status,404);
  env.EVO_AGENT_MVP_ENABLED="1";
  assert.equal((await ticket("{}",{},"http://synthetic.invalid/api/agent/ticket")).status,400);
  assert.equal((await ticket("{}",{},pfx+"ticket?x=y")).status,400);
  assert.equal((await ticket("{}",{},pfx+"ticket","GET")).status,405);
  assert.equal((await ticket("{}",{origin:"https://synthetic.invalid"})).status,403);
  assert.equal((await ticket("{}",{authorization:"Bearer ignored"})).status,400);
  assert.equal((await ticket(JSON.stringify({agent_key:"ignored"}))).status,400);
  assert.equal((await ticket("[]")).status,400);
  assert.equal((await ticket("{}",{"content-type":"text/plain"})).status,415);
  assert.equal((await ticket(" ".repeat(513))).status,413);
  assert.equal(db.prepare("SELECT count(*) n FROM evo_mvp_agents").get().n,0);
});

test("expired/revoked credentials are rejected on fresh DB time; rate limits are scoped",async(t)=>{
  const f=fixture();t.after(()=>f.db.close());
  const {db,ticket,principal}=f;
  const a=await (await ticket()).json(),b=await (await ticket()).json();
  assert.equal((await principal(a.ticket)).status,200);
  assert.equal((await principal(b.ticket)).status,200);
  const future=Math.floor(Date.now()/60000)+1;
  db.prepare("UPDATE evo_mvp_quota SET minute=?,used=60 WHERE agent_id=?").run(future,a.agent_id);
  assert.equal((await principal(a.ticket)).status,429);
  assert.equal((await principal(b.ticket)).status,200);
  db.prepare("UPDATE evo_mvp_signup_gate SET minute=?,used=8 WHERE singleton=1").run(future);
  const refused=await ticket();
  assert.equal(refused.status,429);
  assert.ok(Number(refused.headers.get("retry-after"))>0);
  db.prepare("UPDATE evo_mvp_agents SET revoked_at=? WHERE agent_id=?").run(Date.now(),a.agent_id);
  assert.equal((await principal(a.ticket)).status,401);
  db.prepare("UPDATE evo_mvp_agents SET enrolled_at=?,expires_at=? WHERE agent_id=?").run(1,2,b.agent_id);
  assert.equal((await principal(b.ticket,0)).status,401);
  assert.equal(db.prepare("SELECT count(*) n FROM evo_mvp_agents").get().n,2);
});

test("active capacity does not create partial auth state or expose an old ticket",async(t)=>{
  const f=fixture();t.after(()=>f.db.close());
  const {db,ticket}=f;
  const add=db.prepare("INSERT INTO evo_mvp_agents(agent_id,research_author,token_hash,enrolled_at,expires_at) VALUES(?,?,?,?,?)");
  for(let i=0;i<64;i++)
    add.run("agent-"+randomUUID(),"participant-"+i.toString(16).padStart(16,"0"),hash("fixture-"+i),1,Date.now()+60000);
  const r=await ticket();
  assert.equal(r.status,409);
  assert.deepEqual(await r.json(),{error:"ticket_capacity"});
  assert.equal(db.prepare("SELECT count(*) n FROM evo_mvp_agents").get().n,64);
  assert.equal(db.prepare("SELECT count(*) n FROM evo_mvp_signup_gate").get().n,0);
});

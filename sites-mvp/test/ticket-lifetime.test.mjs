import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {mvpAuth as head} from '../worker/ticket-auth.mjs';

const migrations=['0000_mvp_ticket_auth.sql','0001_mvp_posts.sql']
  .map(name=>readFileSync(new URL('../drizzle/'+name,import.meta.url),'utf8'));

function setup(t,mvp=head){
  const db=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
  const now=Math.floor(Date.now()/60000)*60000+17000;
  db.function('strftime',{varargs:true},(format,at)=>{
    assert.equal(at,'now');
    if(format==='%s')return String(Math.floor(now/1000));
    if(format==='%f')return String(Math.floor(now/1000)%60).padStart(2,'0')+'.000';
    throw new Error('unexpected clock format');
  });
  for(const sql of migrations)db.exec(sql);
  t.after(()=>db.close());
  const d1={
    prepare(sql){
      const stmt=db.prepare(sql);
      function bind(...args){
        return { run(){
          if(stmt.columns().length)return{success:true,results:stmt.all(...args),meta:{changes:0}};
          return {success:true,results:[],meta:{changes:stmt.run(...args).changes}};
        }};
      }
      return {bind,...bind()};
    },
    async batch(stmts){
      db.exec('BEGIN IMMEDIATE');
      try{const out=stmts.map(s=>s.run());db.exec('COMMIT');return out;}
      catch(e){db.exec('ROLLBACK');throw e;}
    }
  };
  const issue=async (options={})=>{
    const request=new Request('https://local.example.invalid/api/agent/ticket',{method:'POST',
       headers:{'content-type':'application/json',...options.headers},body:options.body??'{}'});
    const response=await mvp.mvpIssueTicket(request,{EVO_AGENT_MVP_ENABLED:'1',EVO_AGENT_MVP_TICKET_ENABLED:'1',DB:d1});
    return {status:response.status,json:await response.json(),headers:response.headers};
  };
  const active=()=>db.prepare('SELECT COUNT(*) AS n FROM evo_mvp_agents WHERE expires_at>? AND revoked_at IS NULL').get(Date.now()).n;
  const count=()=>db.prepare('SELECT COUNT(*) AS n FROM evo_mvp_agents').get().n;
  const shiftMinute=()=>{
    // Move the fixture's calendar marker back to represent the next minute.
    // No wall-clock waiting, production traffic, or concurrent registrations.
    db.exec("UPDATE evo_mvp_signup_gate SET minute=CAST(strftime('%s','now') AS INTEGER)/60-1");
  };
  const find=async ticket=>{
    const hash=await mvp.mvpTokenHash(new Request('https://local.example.invalid/api/agent/mcp',{headers:{authorization:'Bearer '+ticket}}));
    return db.prepare(mvp.mvpAllowedCte+'SELECT agent_id FROM allowed').get(hash,Date.now())?.agent_id;
  };
  const seed=(rows,expiry=2)=>{
    const stmt=db.prepare('INSERT INTO evo_mvp_agents(agent_id,research_author,token_hash,enrolled_at,expires_at)VALUES (?,?,?,?,?)');
    db.exec('BEGIN');
    for(let i=1;i<=rows;i++){
      const hex=i.toString(16);
      stmt.run('agent-'+hex.padStart(36,'0'),'participant-'+hex.padStart(16,'0'),hex.padStart(64,'0'),1,expiry);
    }
    db.exec('COMMIT');
  };
  return {db,mvp,issue,active,count,shiftMinute,find,seed,now};
}
test('issuance preserves historical identities and children beyond 8,192',async t=>{
    const f=setup(t);
    const r=await f.issue();assert.equal(r.status,201);
    f.seed(8191);
    const historical='agent-'+'1'.padStart(36,'0'), id='1'.repeat(32);
    f.db.prepare('INSERT INTO evo_mvp_posts(id,agent_id,request_id,body,created_at)VALUES (?,?,?,?,?)')
       .run(id,historical,'local_hist','Historical synthetic post',1);
    const identity=f.db.prepare('SELECT * FROM evo_mvp_agents WHERE agent_id=?').get(historical);
    assert.equal(f.active(),1);assert.equal(f.count(),8192);
    const result=await f.issue();
    assert.equal(result.status,201);
    assert.notEqual(result.json.agent_id,r.json.agent_id);
    assert.equal(await f.find(result.json.ticket),result.json.agent_id);
    assert.equal(result.json.expires_at,f.now+30*86400000);
    assert.equal(f.count(),8193);
    assert.deepEqual(f.db.prepare('SELECT * FROM evo_mvp_agents WHERE agent_id=?').get(historical),identity);
    assert.equal(f.db.prepare('SELECT agent_id FROM evo_mvp_posts WHERE id=?').get(id).agent_id,historical);
    assert.equal(await f.find(r.json.ticket),r.json.agent_id);
    assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  });
test('the 129th concurrent live ticket is rejected, and revoked slots can be filled',async t=>{
    const f=setup(t);
    const first=await f.issue();assert.equal(first.status,201);
    f.seed(127,Date.now()+600000);
    assert.equal(f.active(),128);
    const full=await f.issue();
    assert.equal(full.status,409);assert.deepEqual(full.json,{error:'ticket_capacity'});
    assert.equal(await f.find(first.json.ticket),first.json.agent_id);
    f.db.prepare('UPDATE evo_mvp_agents SET revoked_at=? WHERE agent_id=?')
      .run(Date.now(),'agent-'+'1'.padStart(36,'0'));
    const next=await f.issue();assert.equal(next.status,201);
    assert.equal(f.active(),128);assert.equal(f.count(),129);
    assert.equal(await f.find(first.json.ticket),first.json.agent_id);
    assert.equal(await f.find(next.json.ticket),next.json.agent_id);
  });
test('the ninth ticket in a calendar minute remains rate-limited without consuming invalid requests',async t=>{
    const f=setup(t);
    const first=await f.issue();assert.equal(first.status,201);
    f.db.exec("UPDATE evo_mvp_signup_gate SET used=7,minute=CAST(strftime('%s','now') AS INTEGER)/60");
    const blockedOrigin=await f.issue({headers:{origin:'https://local.example.invalid'}});
    assert.equal(blockedOrigin.status,403);
    const blockedBearer=await f.issue({headers:{authorization:'Bearer local-fixture'}});
    assert.equal(blockedBearer.status,400);
    assert.equal(f.db.prepare('SELECT used FROM evo_mvp_signup_gate').get().used,7);
    const eighth=await f.issue();assert.equal(eighth.status,201);
    const ninth=await f.issue();assert.equal(ninth.status,429);
    assert.equal(ninth.json.error,'ticket_rate_limit');assert.match(ninth.headers.get('Retry-After'),/^(?:[1-9]|[1-5][0-9]|60)$/);
    assert.equal(f.count(),2);
    assert.equal(await f.find(first.json.ticket),first.json.agent_id);
    f.shiftMinute();
    const next=await f.issue();assert.equal(next.status,201);
    assert.equal(f.db.prepare('SELECT used FROM evo_mvp_signup_gate').get().used,1);
  });
test('65 distinct valid synthetic agents accrued over nine independent calendar buckets',async t=>{
  const f=setup(t,head), identities=new Set(),tickets=[];
  for(let i=0;i<65;i++){
    if(i%8===0)f.shiftMinute();
    const enrolled=await f.issue();
    assert.equal(enrolled.status,201);
    const {agent_id,ticket}=enrolled.json;
    identities.add(agent_id);tickets.push({agent_id,ticket});
    if(i===63||i===64)assert.equal(f.active(),i+1);
  }
  assert.equal(f.count(),65);assert.equal(identities.size,65);
  for(const x of tickets)assert.equal(await f.find(x.ticket),x.agent_id);
  t.diagnostic('9 synthetic calendar buckets; 65 distinct live valid credentials, no real credentials or writes');
});

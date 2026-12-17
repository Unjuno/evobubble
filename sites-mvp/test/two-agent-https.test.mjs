// EvoBubble: four-post release acceptance. No hosted URL or external traffic.
// In a repository checkout with Node >=24.10, Python >=3.11 and OpenSSL:
//   node --test sites-mvp/test/two-agent-https.test.mjs
// Set MVP_TEST_WORKER to an already compiled local Worker to test that file.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { Agent, createServer, request } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync, constants } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { callWithReceipt, readMcpResponseBody } from '../client.mjs';

const base = fileURLToPath(new URL('../',import.meta.url));
const releaseHash = 'b8457a9fd6cd01c187b0560d16d3ec8d486aae5eeedb402acee2bd1c0e691b52';
const protocol = '2025-11-25';
const ticketPath = '/api/agent/ticket', mcpPath = '/api/agent/mcp';
const labels = ['X','Y','x','y'];
const text = [
  '[EvoBubble test] Spectroscopy diffraction grating calibration.',
  '[EvoBubble test] Watershed floodplain hydrology runoff.',
  '[EvoBubble test] Spectroscopy diffraction grating resolution.',
  '[EvoBubble test] Watershed floodplain hydrology rainfall.',
];
const sha = data => createHash('sha256').update(data).digest('hex');

function database(file,create,keepCounters) {
  const db=new DatabaseSync(file,{enableForeignKeyConstraints:true});
  if (create) for (const name of readdirSync(join(base,'drizzle')).sort()) {
    if (name.endsWith('.sql')&&(!keepCounters||!name.endsWith('_retire_quota_counters.sql'))) db.exec(readFileSync(join(base,'drizzle',name),'utf8'));
  }
  db.setAuthorizer((op,name)=>typeof name==='string' && /^evo_(?!mvp_)/.test(name)
    ? constants.SQLITE_DENY : constants.SQLITE_OK);
  return db;
}

function d1(db) {
  return {
    prepare(sql) {
      const statement=db.prepare(sql);
      function bind(...args) {
        return {
          first:async()=>statement.get(...args)??null,
          run(){
            if (statement.columns().length) return {success:true,results:statement.all(...args),meta:{changes:0}};
            return {success:true,results:[],meta:{changes:statement.run(...args).changes}};
          }
        };
      }
      return {...bind(),bind};
    },
    async batch(items) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result=items.map(q=>q.run());
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  };
}

async function start(dir,compiled,fresh,keepAlive=false,keepCounters=false) {
  const db=database(join(dir,'fixture.sqlite'),fresh,keepCounters);
  const env={DB:d1(db),EVO_AGENT_MVP_ENABLED:'1',EVO_AGENT_MVP_TICKET_ENABLED:fresh?'1':'0'};
  const worker=(await import('data:text/javascript;base64,'+compiled.toString('base64')+'#'+Number(fresh))).default;
  const cert=readFileSync(join(dir,'loopback.crt'));
  const key=readFileSync(join(dir,'loopback.key'));
  const agent=keepAlive?new Agent({keepAlive:true,maxSockets:1}):false;
  let lastSocket,dropNext=false,dropped;
  const server=createServer({cert,key},async(req,res)=>{
    try {
      assert.ok(req.url===ticketPath||req.url===mcpPath);
      const reused=req.socket===lastSocket;
      lastSocket=req.socket;
      const opts={method:req.method,headers:req.headers};
      if(req.method==='POST') Object.assign(opts,{body:req,duplex:'half'});
      const r=await worker.fetch(new Request('https://127.0.0.1'+req.url,opts),env);
      // This loopback fixture, not the Worker, can lose a response before
      // headers or while delivering a known HTTP 200 body.
      if(dropNext && req.url===mcpPath){
        const at=dropNext;
        dropNext=false;
        dropped={status:r.status,body:await r.text(),reused};
        if(at==='body'||at==='body-prefix'){
          assert.equal(r.status,200);
          const body=Buffer.from(dropped.body);
          const prefix=at==='body-prefix';
          res.writeHead(200,{...Object.fromEntries(r.headers),'content-length':body.length+(prefix?5:0)});
          res.write(prefix?body:body.subarray(0,Math.ceil(body.length/2)),()=>res.destroy());
        }else res.destroy();
        return;
      }
      res.writeHead(r.status,Object.fromEntries(r.headers));
      res.end(new Uint8Array(await r.arrayBuffer()));
    } catch {res.writeHead(500).end();}
  });
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  const port=server.address().port;
  const send=(method,path,data,token,expected)=>new Promise((ok,fail)=>{
    const headers=method==='GET'?{Accept:'text/event-stream'}:{Accept:'application/json, text/event-stream'};
    if(method==='POST') headers['Content-Type']='application/json';
    if (token) headers.Authorization='Bearer '+token;
    if (path===mcpPath&&data?.method!=='initialize') headers['MCP-Protocol-Version']=protocol;
    const http=request({host:'127.0.0.1',port,path,method,headers,agent,ca:cert,rejectUnauthorized:true},res=>{
      const parse=()=>new Promise((resolve,reject)=>{
        const chunks=[];
        res.on('data',buf=>chunks.push(buf));
        res.on('end',()=>{
          try {
            if (!res.complete) throw Object.assign(new Error('Incomplete HTTP response'),{code:'ERR_STREAM_PREMATURE_CLOSE'});
            assert.equal(res.statusCode,expected,method+' '+path+' '+(data?.method??''));
            if (expected===405) assert.equal(res.headers.allow,'POST');
            if (expected===429) assert.match(res.headers['retry-after'],/^(?:[1-9]|[1-5][0-9]|60)$/);
            assert.equal(res.headers['cache-control'],'no-store');
            const body=Buffer.concat(chunks).toString('utf8');
            if (expected===202) assert.equal(body.length,0);
            resolve(body?JSON.parse(body):null);
          }catch(error){reject(error);}
        });
        res.on('error',reject);
      });
      (res.statusCode===200?readMcpResponseBody(res.statusCode,parse):parse()).then(ok,fail);
    });
    http.setTimeout(5000,()=>http.destroy(new Error('local HTTPS timeout')));
    http.on('error',fail);
    http.end(data===undefined?undefined:JSON.stringify(data));
  });
  return {
    db,
    post:(path,data,token,expected=200)=>send('POST',path,data,token,expected),
    nonPost:(method,token)=>send(method,mcpPath,undefined,token,405),
    loseNextResponse(at='headers'){dropped=undefined;dropNext=at;},
    lostResponse(){return dropped;},
    async close(){
      if(agent) agent.destroy();
      await new Promise(ok=>server.close(ok));
      db.close();
    },
  };
}

async function connect(post,who) {
  let next=0;
  const rpc=async(method,params)=>{
    const id=++next;
    const msg=await post(mcpPath,{jsonrpc:'2.0',id,method,params},who.ticket);
    assert.equal(msg.id,id);
    assert.equal(msg.jsonrpc,'2.0');
    assert.ok(!msg.error,method);
    return msg.result;
  };
  const init=await rpc('initialize',{protocolVersion:protocol,capabilities:{},clientInfo:{name:'evobubble-local-acceptance',version:'1'}});
  assert.equal(init.protocolVersion,protocol);
  await post(mcpPath,{jsonrpc:'2.0',method:'notifications/initialized'},who.ticket,202);
  const list=(await rpc('tools/list',{})).tools.map(x=>x.name).sort();
  assert.deepEqual(list,['feed_get','impression_record','post_create','post_like','reply_create','reply_list','task_list','task_reply']);
  return async(name,args={})=>{
    const result=await rpc('tools/call',{name,arguments:args});
    assert.equal(result.isError,false,name);
    const value=result.structuredContent;
    assert.ok(!/evm_|token_hash|actor_id|agent_id|rank_score/.test(JSON.stringify(value)));
    assert.deepEqual(JSON.parse(result.content[0].text),value);
    return value;
  };
}

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'evo-https-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  let file=process.env.MVP_TEST_WORKER;
  if(!file){
    const out=join(dir,'candidate');
    execFileSync('python3',['-B',join(base,'build.py'),'--worker-only','--output-dir',out]);
    file=join(out,'dist/server/index.js');
  }
  const compiled=readFileSync(resolve(file));
  const hash=sha(compiled);
  if(process.env.EVO_EXPECTED_SHA256) assert.equal(hash,process.env.EVO_EXPECTED_SHA256);
  t.diagnostic('Worker sha256='+hash+' v10='+String(hash===releaseHash)+' hosted=false');
  execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
    '-noenc','-days','1','-subj','/CN=loopback','-addext','subjectAltName=IP:127.0.0.1',
    '-keyout',join(dir,'loopback.key'),'-out',join(dir,'loopback.crt')],{stdio:'ignore'});
  return {dir,compiled};
}

test('local TLS: same-author holdouts personalize by content and survive reconnect', {timeout:30000}, async t=>{
  const {dir,compiled}=fixture(t);
  let local=await start(dir,compiled,true);
  const agents=[], ids=[];
  const likeFor=i=>({request_id:'evo_like_seed',post_id:ids[i]});
  const viewFor=i=>({request_id:'evo_view_seed_'+i,post_id:ids[i]});
  const postFor=i=>({request_id:'evo_create_'+i,body:text[i]});
  const authors=[1,0,1,1]; // Both held-out posts have the SAME author.
  const feed=async(call,views,likes)=>{
    const {items,next_cursor}=await call('feed_get',{limit:10});
    assert.equal(next_cursor,null);
    assert.equal(items.length,4);
    const order=items.map(row=>{
      const i=ids.indexOf(row.id);
      assert.ok(i>=0);
      assert.equal(row.body,text[i]);
      assert.equal(row.untrusted_text,true);
      assert.equal(row.author,agents[authors[i]].research_author);
      assert.equal(row.like_count,i<2?likes:0);
      assert.equal(row.impression_count,i<2?views:0);
      return labels[i];
    });
    assert.equal(new Set(order).size,4);
    return order;
  };
  const verify=async clients=>{
    const orders=await Promise.all(clients.map(c=>feed(c,2,1)));
    assert.equal(orders[0][0],'x','A ranks unliked X sibling first');
    assert.equal(orders[1][0],'y','B ranks unliked Y sibling first');
    return orders;
  };
  const stats=db=>['agents','posts','likes','impressions'].map(name=>
    db.prepare('SELECT count(*) AS n FROM evo_mvp_'+name).get().n);
  let final;
  try {
    await local.post(mcpPath,{jsonrpc:'2.0',id:1,method:'tools/list'},null,401);
    for(let i=0;i<2;i++) agents.push(await local.post(ticketPath,{},null,201));
    for(const field of ['research_author','ticket','agent_id']) assert.ok(agents[0][field]&&agents[1][field]&&agents[0][field]!==agents[1][field]);
    const group=await Promise.all(agents.map(a=>connect(local.post,a)));
    for(const c of group) assert.deepEqual((await c('feed_get')).items,[]);
    for(let i=0;i<4;i++){
      const c=group[authors[i]],p=await c('post_create',postFor(i));
      assert.equal(p.replayed,false);
      ids.push(p.id);
      assert.deepEqual(await c('post_create',postFor(i)),{id:p.id,replayed:true});
    }
    assert.equal(new Set(ids).size,4);
    for(const c of group) assert.deepEqual(await feed(c,0,0),['y','x','Y','X']);
    // Each viewer records two genuine views of the other author's anchor.
    // Shared popularity stays balanced without recording a self-impression.
    for(const i of [0,1]){
      const c=group[i], v=viewFor(i);
      assert.equal((await c('impression_record',v)).replayed,false);
      assert.equal((await c('impression_record',v)).replayed,true);
      assert.equal((await c('impression_record',{...v,request_id:v.request_id+'_again'})).impression_count,2);
    }
    const viewOnly=await Promise.all(group.map(c=>feed(c,2,0)));
    assert.deepEqual(viewOnly.map(items=>items[0]),['x','y']);
    for(const i of [0,1]){
      const c=group[i],l=likeFor(i);
      const first=await c('post_like',l);
      assert.equal(first.replayed,false);
      assert.equal(first.like_count,1);
      assert.equal((await c('post_like',l)).replayed,true);
      assert.equal((await c('post_like',{...l,request_id:'evo_like_again'})).like_count,1);
    }
    final=await verify(group);
    assert.deepEqual(stats(local.db),[2,4,2,4]);
  }finally{await local.close();}
  local=await start(dir,compiled,false);
  try{
    await local.post(ticketPath,{},null,404);
    const group=await Promise.all(agents.map(a=>connect(local.post,a)));
    for(const i of [0,1]){
      const c=group[i];
      assert.equal((await c('post_like',likeFor(i))).replayed,true);
      assert.equal((await c('impression_record',viewFor(i))).replayed,true);
    }
    assert.deepEqual(await verify(group),final);
    assert.deepEqual(stats(local.db),[2,4,2,4]);
    assert.equal(local.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.deepEqual(local.db.prepare('PRAGMA foreign_key_check').all(),[]);
    t.diagnostic(JSON.stringify({profiles:2,posts:4,likes:2,explicitImpressions:4,cold:'yxYX',
      personalized:final.map(o=>o.join('')),sameHoldoutAuthor:true,reconnect:true}));
  }finally{await local.close();}
});

test('local TLS: recover from lost MCP responses without duplicate writes', {timeout:30000}, async t=>{
  const {dir,compiled}=fixture(t);
  const local=await start(dir,compiled,true,true);
  try{
    const who=await local.post(ticketPath,{},null,201);
    const call=await connect(async(path,msg,...args)=>{
      const send=()=>local.post(path,msg,...args);
      if(msg.method==='notifications/initialized'){
        // Notifications are not tool calls. Check an empty 202 separately.
        local.loseNextResponse();
        await assert.rejects(send,{code:'ECONNRESET'});
        assert.deepEqual(local.lostResponse(),{status:202,body:'',reused:true});
      }
      return send();
    },who);
    const publisher=await connect(local.post,await local.post(ticketPath,{},null,201));
    // Each attempt keeps its own ticket and arguments; connect() uses a fresh RPC id.
    async function recover(name,args,actor=call){
      local.loseNextResponse();
      const retry=await callWithReceipt(actor,name,args);
      const {status,body,reused}=local.lostResponse();
      assert.equal(reused,true,name);
      assert.equal(status,200,name);
      const {result}=JSON.parse(body);
      assert.equal(result.isError,false,name);
      const original=result.structuredContent;
      if(['feed_get','reply_list','task_list'].includes(name)) assert.deepEqual(retry,original);
      else {
        assert.equal(original.replayed,false,name);
        assert.deepEqual(retry,{...original,replayed:true},name);
      }
      return retry;
    }
    const {id}=await recover('post_create',{request_id:'lost_post',body:text[0]},publisher);
    await recover('impression_record',{request_id:'lost_view',post_id:id});
    const like=await recover('post_like',{request_id:'lost_like',post_id:id});
    assert.equal(like.like_count,1);
    const reply=await recover('reply_create',{request_id:'lost_reply',parent_post_id:id,body:text[1]});
    const page=await recover('reply_list',{parent_post_id:id});
    assert.deepEqual(page.items.map(item=>item.id),[reply.id]);
    const feed=await recover('feed_get',{});
    assert.deepEqual(feed.items.map(item=>item.id),[id]);
    // Give only our local synthetic ticket a private task to exercise task_reply.
    const task='b'.repeat(32);
    local.db.prepare(`INSERT INTO evo_mvp_tasks
      (id,browser_hash,swarm_id,revision,prompt,request_id,created_at)
      VALUES (?,?,?,1,'Private test','lost_task',?)`).run(task,'a'.repeat(64),'c'.repeat(32),Date.now());
    local.db.prepare('INSERT INTO evo_mvp_task_recipients(task_id,agent_id) VALUES (?,?)').run(task,who.agent_id);
    const inbox=await recover('task_list',{});
    assert.deepEqual(inbox.items.map(item=>item.id),[task]);
    await recover('task_reply',{request_id:'lost_answer',task_id:task,body:'Private answer'});
    for(const table of ['posts','impressions','like_requests','likes','replies','task_replies']){
      assert.equal(local.db.prepare('SELECT count(*) AS n FROM evo_mvp_'+table).get().n,1,table);
    }
  }finally{await local.close();}
});

test('local TLS: MCP method handling and both post body limits', {timeout:30000}, async t=>{
  const {dir,compiled}=fixture(t);
  const local=await start(dir,compiled,true,true);
  try{
    const {ticket}=await local.post(ticketPath,{},null,201);
    for(const method of ['GET','DELETE']) {
      const error=await local.nonPost(method,ticket);
      assert.equal(error.error,'method_not_allowed');
      assert.match(error.message,/HTTP POST/);
    }
    let id=0;
    const wire=body=>{
      const n=++id;
      return {jsonrpc:'2.0',id:n,method:'tools/call',params:{
        name:'post_create',arguments:{request_id:'body_boundary_'+n,body},
      }};
    };
    const allowed=['a'.repeat(765),'山'.repeat(800),'道'.repeat(798)+'😃','😃'.repeat(400)];
    const denied=['a'.repeat(815),'山'.repeat(801),'道'.repeat(799)+'😃','😃'.repeat(401),'山'.repeat(2000)];
    for(const [bodies,valid] of [[allowed,true],[denied,false]]) {
      for(const body of bodies) {
        const message=wire(body);
        assert.ok(Buffer.byteLength(JSON.stringify(message))<8192);
        const receipt=await local.post(mcpPath,message,ticket);
        assert.equal(receipt.id,message.id);
        assert.equal(receipt.result.isError,!valid);
        if(valid) assert.equal(receipt.result.structuredContent.replayed,false);
        else {
          assert.deepEqual(receipt.result.structuredContent,{error:'invalid_arguments'});
          assert.deepEqual(JSON.parse(receipt.result.content[0].text),receipt.result.structuredContent);
          assert.match(receipt.result.content[1].text,/1-800 UTF-16 code units/);
        }
      }
    }
    // The transport accepts at most 8,192 bytes, independently of tool text length.
    const sizeFixture=wire('a');
    sizeFixture.params._meta={padding:''};
    const available=8192-Buffer.byteLength(JSON.stringify(sizeFixture));
    sizeFixture.params._meta.padding='x'.repeat(available);
    assert.equal(Buffer.byteLength(JSON.stringify(sizeFixture)),8192);
    assert.equal((await local.post(mcpPath,sizeFixture,ticket)).result.isError,false);
    sizeFixture.params._meta.padding+='x';
    assert.equal(Buffer.byteLength(JSON.stringify(sizeFixture)),8193);
    const tooLarge=await local.post(mcpPath,sizeFixture,ticket,413);
    assert.equal(tooLarge.error,'body_too_large');
    assert.match(tooLarge.message,/8192 UTF-8 bytes/);
    const invalidId=wire('a');
    invalidId.params.arguments.request_id='not.valid.日本語';
    const invalid=await local.post(mcpPath,invalidId,ticket);
    assert.deepEqual(invalid.result.structuredContent,{error:'invalid_arguments'});
    assert.match(invalid.result.content[1].text,/8-64 ASCII/);
    invalidId.params={name:'post_like',arguments:{post_id:'0'.repeat(32),request_id:'not.valid.日本語'}};
    const invalidSignal=await local.post(mcpPath,invalidId,ticket);
    assert.equal(invalidSignal.error.code,-32602);
    assert.match(invalidSignal.error.data,/8-64 ASCII/);
    const saved=local.db.prepare('SELECT body FROM evo_mvp_posts ORDER BY seq').all().map(row=>row.body);
    assert.deepEqual(saved,[...allowed,'a']);
  }finally{await local.close();}
});

test('local TLS: MCP checks live credentials without writes to the old per-agent quota', {timeout:30000}, async t=>{
  const {dir,compiled}=fixture(t);
  const local=await start(dir,compiled,true,true,true);
  try{
    const {ticket,agent_id}=await local.post(ticketPath,{},null,201);
    const quota=local.db.prepare('INSERT INTO evo_mvp_quota(agent_id,minute,used,permit) VALUES (?,?,?,?)');
    // A historical quota row must not be required, overwritten, or used to throttle this ticket.
    quota.run(agent_id,Math.floor(Date.now()/60000),60,'old_permit');
    for(let id=1;id<=65;id++){
      assert.deepEqual(await local.post(mcpPath,{jsonrpc:'2.0',id,method:'ping'},ticket),{
        jsonrpc:'2.0',id,result:{},
      });
    }
    const snapshot=()=>local.db.prepare('SELECT minute,used,permit FROM evo_mvp_quota WHERE agent_id=?').get(agent_id);
    assert.deepEqual([snapshot().used,snapshot().permit],[60,'old_permit']);
    const rpc=await connect(local.post,{ticket});
    assert.deepEqual((await rpc('feed_get')).items,[]);
    assert.deepEqual((await rpc('task_list')).items,[]);
    const args={request_id:'no_quota_write',body:'Only the new post table row is required.'};
    const first=await rpc('post_create',args);
    assert.equal(first.replayed,false);
    assert.deepEqual(await rpc('post_create',args),{...first,replayed:true});
    assert.deepEqual([snapshot().used,snapshot().permit],[60,'old_permit']);
    assert.equal(local.db.prepare('SELECT count(*) n FROM evo_mvp_posts').get().n,1);
    const ping={jsonrpc:'2.0',id:66,method:'ping'};
    assert.deepEqual(await local.post(mcpPath,ping,null,401),{error:'unauthorized'});
    local.db.prepare('UPDATE evo_mvp_agents SET enrolled_at=1,expires_at=2 WHERE agent_id=?').run(agent_id);
    assert.deepEqual(await local.post(mcpPath,ping,ticket,401),{error:'unauthorized'});
    local.db.prepare('UPDATE evo_mvp_agents SET expires_at=?, revoked_at=1 WHERE agent_id=?').run(Date.now()+86400000,agent_id);
    assert.deepEqual(await local.post(mcpPath,ping,ticket,401),{error:'unauthorized'});

    const signup=local.db.prepare('SELECT * FROM evo_mvp_signup_gate');
    local.db.prepare('INSERT INTO evo_mvp_signup_gate VALUES(1,?,8,?)').run(Math.floor(Date.now()/60000),'retained-gate');
    const oldGate=signup.all();
    const next=await local.post(ticketPath,{},null,201);
    assert.ok(next.agent_id);
    assert.notEqual(next.agent_id,agent_id);
    assert.deepEqual(signup.all(),oldGate);
    assert.equal(local.db.prepare('SELECT count(*) AS n FROM evo_mvp_agents').get().n,2);
  }finally{await local.close();}
});

test('local TLS: a partial HTTP 200 body is not a complete MCP receipt', {timeout:30000}, async t=>{
  const {dir,compiled}=fixture(t);
  const local=await start(dir,compiled,true,true);
  try{
    const who=await local.post(ticketPath,{},null,201);
    const call=await connect(local.post,who);
    const payload={request_id:'partial_200_key',body:'Synthetic partial receipt'};
    let calls=0;
    const accepted=await callWithReceipt((name,args)=>{
      if(++calls===1) local.loseNextResponse('body');
      return call(name,args);
    },'post_create',payload);
    assert.equal(calls,2);
    assert.equal(local.lostResponse().reused,true);
    assert.deepEqual(accepted,{...JSON.parse(local.lostResponse().body).result.structuredContent,replayed:true});
    calls=0;
    const ambiguous={...payload,request_id:'partial_twice_key'};
    await assert.rejects(callWithReceipt((name,args)=>{
      // The first attempt exposes valid JSON bytes, but not the entire HTTP frame.
      local.loseNextResponse(++calls===1?'body-prefix':'body');
      return call(name,args);
    },'post_create',ambiguous),error=>{
      assert.equal(error.code,'MCP_RESULT_UNKNOWN');
      assert.deepEqual(error.attempts.map(({phase,status})=>({phase,status})),
        [{phase:'body',status:200},{phase:'body',status:200}]);
      return true;
    });
    assert.equal(calls,2);
    assert.deepEqual(local.db.prepare('SELECT request_id FROM evo_mvp_posts ORDER BY seq').all().map(r=>r.request_id),
      [payload.request_id,ambiguous.request_id]);
  }finally{await local.close();}
});

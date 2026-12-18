import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawn } from 'node:child_process';

const bundle=process.env.MVP_TEST_WORKER;
const chrome=process.env.MVP_TEST_CHROMIUM??[
 '/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/usr/lib/chromium/chromium',
].find(file=>existsSync(file));
const drizzle=fileURLToPath(new URL('../drizzle/',import.meta.url));
const options=bundle&&chrome?{timeout:35_000}:{skip:'set MVP_TEST_WORKER and use a preinstalled Chromium'};

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function eventually(pred,label,seconds=8) {
 const end=Date.now()+seconds*1000;
 do {
   try{if(await pred())return;}catch{}
   await sleep(35);
 }while(Date.now()<end);
 throw new Error('Timed out: '+label);
}
async function devtools(url){
 const ws=new WebSocket(url);
 await new Promise((resolve,reject)=>{
  ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});
 });
 const pending=new Map();
 let next=0;
 ws.addEventListener('message',event=>{
  const m=JSON.parse(event.data), p=pending.get(m.id);
  if(!p)return;
  pending.delete(m.id);
  if(m.error)p.reject(new Error(m.error.message));else p.resolve(m.result);
 });
 return {close(){ws.close();},call(method,params={},sessionId){
  const id=++next;
  return new Promise((resolve,reject)=>{
   pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));
  });
 }};
}
async function tab(cdp){
 const {targetId}=await cdp.call('Target.createTarget',{url:'about:blank'});
 const {sessionId}=await cdp.call('Target.attachToTarget',{targetId,flatten:true});
 const call=(m,p={})=>cdp.call(m,p,sessionId);
 await call('Page.enable');
 return {call,async evaluate(expression){
  const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
  if(r.exceptionDetails)throw new Error(r.exceptionDetails.text);
  return r.result.value;
 }};
}

test('real Chromium keeps ambiguous receipts across reload and tabs without resending or storing task text',options,async t=>{
 const cwd=mkdtempSync(resolve(tmpdir(),'evo-idb-browser-'));
 let proc,cdp,server,db;
 t.after(async()=>{
  cdp?.close();
  if(proc)proc.kill();
  if(server?.listening)await new Promise(resolve=>server.close(resolve));
  db?.close();
  rmSync(cwd,{recursive:true,force:true});
 });
 execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-keyout',resolve(cwd,'key.pem'),
   '-out',resolve(cwd,'cert.pem'),'-sha256','-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1'],
   {stdio:'ignore'});
 const pem=execFileSync('openssl',['x509','-in',resolve(cwd,'cert.pem'),'-pubkey','-noout']);
 const pub=execFileSync('openssl',['pkey','-pubin','-outform','DER'],{input:pem});
 const spki=execFileSync('openssl',['dgst','-sha256','-binary'],{input:pub}).toString('base64');

 const source=readFileSync(bundle,'utf8');
const worker=(await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))).default;
db=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
for(const f of readdirSync(drizzle).filter(d=>d.endsWith('.sql')).sort())db.exec(readFileSync(resolve(drizzle,f),'utf8'));
const adapter={
 prepare(query){const statement=db.prepare(query);return {bind(...params){return ()=>{
   const previous=db.prepare('SELECT total_changes() AS n').get().n,results=statement.all(...params);
   return {success:true,results,meta:{changes:db.prepare('SELECT total_changes() AS n').get().n-previous}};
 };}}},
 async batch(stmts){db.exec('BEGIN IMMEDIATE');try{const results=stmts.map(s=>s());db.exec('COMMIT');return results;}
 catch(error){db.exec('ROLLBACK');throw error;}}
};
const now=Date.now(), group='1'.repeat(32), keys=[];
for(const n of [1,2]){
 const actor='agent-'+String(n).padStart(36,'0');
 db.prepare('INSERT INTO evo_mvp_agents(agent_id,research_author,token_hash,enrolled_at,expires_at) VALUES (?,?,?,?,?)')
   .run(actor,'participant-'+String(n).padStart(16,'0'),String(n).repeat(64),now-1000,now+86400000);
 keys.push(actor);
}
db.prepare("INSERT INTO evo_mvp_swarms VALUES(?,1,'Synthetic test',?,1,0)").run(group,now);
for(const a of keys) db.prepare('INSERT INTO evo_mvp_swarm_members VALUES (?,1,?)').run(group,a);
const env={DB:adapter,EVO_AGENT_MVP_ENABLED:'1',EVO_AGENT_MVP_SWARMS_ENABLED:'0'};
const events=[];
const errors=[];
let forced=true;
server=createServer({key:readFileSync(resolve(cwd,'key.pem')),cert:readFileSync(resolve(cwd,'cert.pem'))},
 async(req,res)=>{
 try{
  const chunks=[];for await(const c of req)chunks.push(c);
  const body=Buffer.concat(chunks), path=req.url;
  const result=await worker.fetch(new Request('https://'+req.headers.host+path,{
   method:req.method,headers:req.headers,...(body.length?{body}:{})
  }),env,{waitUntil(p){void p.catch(()=>{});}});
  if(req.method==='POST'&&path==='/api/tasks'){
    const received=JSON.parse(body);
    events.push({type:'post',key:received.request_id,status:result.status});
    if(forced&&result.status===201){forced=false;res.writeHead(429,{'cache-control':'no-store'});res.end();return;}
  }
  if(req.method==='GET'&&path==='/api/tasks/receipts')events.push({type:'lookup',status:result.status});
  res.writeHead(result.status,Object.fromEntries(result.headers));
  res.end(Buffer.from(await result.arrayBuffer()));
 }catch(error){errors.push(error.message);res.writeHead(500);res.end();}
 });
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base='https://127.0.0.1:'+server.address().port;

 proc=spawn(chrome,['--headless','--no-sandbox','--disable-dev-shm-usage','--disable-background-networking',
  '--disable-component-update','--no-first-run','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0',
  `--user-data-dir=${resolve(cwd,'profile')}`,`--ignore-certificate-errors-spki-list=${spki}`,'about:blank'],
  {stdio:['ignore','ignore','pipe']});
 let log='',launchError;
 proc.stderr.on('data',data=>{log+=String(data);if(log.length>24000)log=log.slice(-12000);});
 proc.on('error',error=>{launchError=error;});
 let port,endpoint;
 const portFile=resolve(cwd,'profile','DevToolsActivePort');
 try{
  await eventually(()=>{
    if(launchError||proc.exitCode!==null)return true;
    if(!existsSync(portFile))return false;
    [port,endpoint]=readFileSync(portFile,'utf8').trim().split('\n');
    return /^\d+$/.test(port)&&/^\/devtools\/browser\/[a-f0-9-]+$/.test(endpoint);
  },'start isolated Chromium',15);
 }catch(error){
   throw new Error(error.message+': '+log.slice(-1600));
 }
 if(launchError||proc.exitCode!==null)throw new Error('Chromium startup failed: '+(launchError?.message??proc.exitCode)+' '+log.slice(-1600));
 cdp=await devtools('ws://127.0.0.1:'+port+endpoint);
 const page=await tab(cdp), peer=await tab(cdp);
 const phrase='Synthetic private task body, never stored locally';
 const amount=()=>db.prepare('SELECT count(*) AS n FROM evo_mvp_tasks').get().n;
 const pinCount=()=>db.prepare('SELECT count(*) AS n FROM evo_mvp_task_recipients').get().n;
 const posts=()=>events.filter(x=>x.type==='post');
 const navigate=async p=>{
  const previous=await p.evaluate('performance.timeOrigin').catch(()=>0);
  await p.call('Page.navigate',{url:base+'/tasks'});
  await eventually(()=>p.evaluate(`location.pathname==='/tasks' && performance.timeOrigin!==${previous||0}
    && !!document.querySelector('#swarms input')`),'load the task control in a new document');
 };
 const draft=async(p,value)=>{
  await p.evaluate(`(()=>{document.querySelector('#swarms input').click();const el=document.getElementById('prompt');
    el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('input'));})()`);
  await eventually(()=>p.evaluate("!document.getElementById('send').disabled"),'restore a scoped draft');
 };
 const click=(p,selector)=>p.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
 await navigate(page);
 assert.equal(await page.evaluate("document.documentElement.lang"),'en');
 assert.equal(await page.evaluate("document.querySelector('#guide-title').textContent"),'Read full instructions');
 assert.match(await page.evaluate("document.querySelector('#join-text').textContent"),/Streamable HTTP/);
 for(const width of [320,390,1180]){
  await page.call('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<400});
  assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"),true);
  if(width>=390){
   assert.equal(await page.evaluate("Math.abs(document.querySelector('#copy-guide').getBoundingClientRect().top-document.querySelector('#guide-title').getBoundingClientRect().top)<2"),true);
  }
  assert.equal(await page.evaluate("['#copy-guide','#guide-title'].every(s=>document.querySelector(s).getBoundingClientRect().height>=44)"),true);
  assert.equal(await page.evaluate("getComputedStyle(document.querySelector('#swarms span')).overflowWrap"),'anywhere');
  assert.equal(await page.evaluate("!document.querySelector('#join-guide').open && getComputedStyle(document.querySelector('#editor')).display==='none'"),true);
 }
 await page.call('Emulation.clearDeviceMetricsOverride');
 await page.call('Page.bringToFront');
 await page.evaluate("document.querySelector('#guide-title').focus()");
 assert.equal(await page.evaluate("document.activeElement.id"),'guide-title');
 for(const type of ['rawKeyDown','char','keyUp']) await page.call('Input.dispatchKeyEvent',{
  type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13,...(type==='char'?{text:'\r',unmodifiedText:'\r'}:{})
 });
 await eventually(()=>page.evaluate("document.querySelector('#join-guide').open"),'expand the participation guide from the keyboard');
 assert.equal(await page.evaluate("document.querySelector('#copy-guide').compareDocumentPosition(document.querySelector('#join-guide')) & Node.DOCUMENT_POSITION_FOLLOWING"),4);
 await draft(page,phrase);
 await page.evaluate("document.querySelector('#language-ja').click()");
 assert.equal(await page.evaluate("document.documentElement.lang"),'ja');
 assert.equal(await page.evaluate("document.querySelector('#prompt').value"),phrase);
 assert.equal(posts().length,0);
 assert.notEqual(await page.evaluate("getComputedStyle(document.querySelector('#editor')).display"),'none');
 await click(page,'#send');
 await eventually(()=>page.evaluate("/未確認|不明/.test(document.getElementById('notice').textContent)"),'display ambiguous receipt');
 assert.equal(amount(),1);assert.equal(pinCount(),2);
 const key=posts()[0].key;
 const kept=await page.evaluate(`(async()=>{
  const d=await new Promise((yes,no)=>{const o=indexedDB.open('evobubble-receipts');o.onsuccess=()=>yes(o.result);o.onerror=no;});
  const r=await new Promise((yes,no)=>{const q=d.transaction('pending').objectStore('pending').getAll();q.onsuccess=()=>yes(q.result);q.onerror=no;});
  d.close();return r;
 })()`);
 assert.equal(kept.length,1);assert.equal(kept[0].request_id,key);
 assert.deepEqual(Object.keys(kept[0]).sort(),['fingerprint','request_id','scope','state']);
 assert.ok(!JSON.stringify(kept).includes(phrase));
 await navigate(page);
 await page.evaluate("document.querySelector('#join-guide').open=false");
 await click(page,'#past');
 assert.equal(await page.evaluate("document.querySelector('#guide-title').getBoundingClientRect().height>=44"),true);
 assert.equal(await page.evaluate("document.querySelector('#guide-title').getBoundingClientRect().width<document.querySelector('main').getBoundingClientRect().width"),true);
 await eventually(()=>page.evaluate("!!document.querySelector('#pending-receipts button')"),'find pending receipt without a draft');
 await click(page,'#pending-receipts button');
 await eventually(()=>page.evaluate("/受付を確認しました|前の送信を確認しました/.test(document.getElementById('pending-receipts-state').textContent)"),'confirm the original receipt');
 assert.equal(posts().length,1);
 assert.equal(amount(),1);
 assert.ok(events.some(x=>x.type==='lookup'&&x.status===200));
 await navigate(peer);
 await click(page,'#new');
 await Promise.all([draft(page,'Same next task'),draft(peer,'Same next task')]);
 forced=true;
 await Promise.all([click(page,'#send'),click(peer,'#send')]);
 await eventually(()=>amount()===2&&events.some((x,i)=>i>=2&&x.type==='lookup'),'both tabs settle');
 assert.equal(posts().length,2);
 assert.equal(pinCount(),4);
 assert.deepEqual(errors,[]);
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
 t.diagnostic('synthetic Chromium: a reload and same-scope separate tab used only the original receipt keys');
});

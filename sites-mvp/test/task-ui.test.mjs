import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { serveTaskUi } from '../worker/task-ui.mjs';

const page = () => serveTaskUi(new Request('https://local.invalid/tasks'));
const swarm = {swarm_id:'a'.repeat(32), revision:1, label:'分散処理', member_count:4};
const task = {id:'b'.repeat(32),prompt:'負荷を見積もって',created_at:1700000000000,swarm_id:'a'.repeat(32),revision:1};
const ok = data => Response.json(data);

test('private form: English document default, unique nonce and no HTML injection sinks', async () => {
  const a = await page(), b = await page();
  assert.equal(a.status, 200);
  assert.match(a.headers.get('content-type'), /text\/html/i);
  assert.match(a.headers.get('cache-control'), /no-store/);
  assert.equal(a.headers.get('referrer-policy'), 'no-referrer');
  const csp = a.headers.get('content-security-policy');
  assert.notEqual(csp, b.headers.get('content-security-policy'));
  const html = await a.text();
  const nonce = csp.match(/script-src 'nonce-([a-zA-Z0-9_-]+)'/)[1];
  assert.ok(html.includes('<script nonce="' + nonce + '">'));
  assert.ok(html.includes('<style nonce="' + nonce + '">'));
  assert.match(html, /<html lang="en"/);
  assert.match(html, /name="viewport"/);
  assert.match(html, /<label[^>]*\bfor="prompt"[^>]*>/);
  assert.match(html, /maxlength="800"/);
  assert.match(html, /:focus-visible/);
  assert.ok(['投稿と返信', '最新20件', '30日', '移行できません', '投稿や返信は削除されません'].every(text => html.includes(text)));
  assert.doesNotMatch(html, /innerHTML|insertAdjacentHTML|sessionStorage|document\.cookie|unsafe-inline/i);
});

// Exercise the page's real inline client with a minimal element/event adapter, not a network server.
async function browser(responses,indexedDB=durable(),options={}) {
  const html = await (await page()).text();
  const fields = new Map(), requests = [];
  function element(tag, attrs='') {
    return {tag, children:[], value:'', textContent:'', open:false, hidden:/(?:^|\s)hidden(?:\s|$|=)/.test(attrs),
      setAttribute(key,value) { this[key] = value; },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; this.textContent = ''; },
      addEventListener(event, callback) { this['on' + event] = callback; },
      focus() { this.focused = true; }
    };
  }
  for (const [,tag,attrs,id] of html.matchAll(/<(\w+)([^>]*\bid="([\w-]+)"[^>]*)>/g)) fields.set(id,element(tag,attrs));
  const get = id => { assert.ok(fields.has(id), id); return fields.get(id); };
  let poll;
  const document = {getElementById:get,createElement:element,hidden:false,documentElement:{},querySelectorAll:()=>[...fields.values()],defaultView:{setInterval(fn){poll=fn;},localStorage:options.storage??{getItem:()=> 'ja'}}};
  async function fetch(url, opts) {
    requests.push({url, ...opts});
    const r = responses.shift();
    assert.ok(r, 'unexpected fetch: ' + url);
    if (r instanceof Error) throw r;
    if (typeof r==='function') return r();
    if (r.ok && url==='/api/tasks/swarms' && opts.headers?.['X-EvoBubble-Receipt']==='1') {
      const payload=await r.json();
      if(!payload.receipt_scope)payload.receipt_scope=scope;
      return ok(payload);
    }
    return r;
  }
  vm.runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1], {
    document, navigator:options.navigator, fetch, crypto, indexedDB, TextEncoder, AbortSignal, URL, Intl, setTimeout, clearTimeout
  });
  await new Promise(resolve => setImmediate(resolve));
  const submit = async () => {
    await get('compose').onsubmit({preventDefault(){}});
    await new Promise(resolve => setImmediate(resolve));
  };
  const select = async () => {
    const radio = get('swarms').children[0].children[0];
    radio.checked = true;
    await radio.onchange();
    get('prompt').value = task.prompt;
    await get('prompt').oninput();
  };
  return {get,requests,submit,select,document,tick:()=>poll()};
}


// Minimal serialized IndexedDB adapter: queued transactions commit before submit can fetch.
function durable(){
  const values=new Map(); let tail=Promise.resolve(); let fail=false;
  return {values, get fail(){return fail;}, set fail(v){fail=v;}, open(){
    const req={result:{transaction(){
      const nested=[];let executing=false;
      const tx={objectStore(){
        return {
          index(){return {getAll(scope){return this.get(scope,true);},get:(key,all)=>read(key,all)};},
          get(key){return read(key,false);},
          add(v){values.set(JSON.stringify([v.scope,v.fingerprint]),v);},
          put(v){values.set(JSON.stringify([v.scope,v.fingerprint]),v);},
          delete(k){values.delete(JSON.stringify(k));},
        };
          function read(key,all){
            const req={};
            const deliver=()=>{req.result=all?[...values.values()].filter(v=>v.scope===key):values.get(JSON.stringify(key));req.onsuccess?.();};
            if(executing)nested.push(deliver);
            else tail=tail.then(()=>new Promise(resolve=>setImmediate(()=>{
              if(fail){tx.onabort?.();resolve();return;}
              executing=true;deliver();
              while(nested.length)nested.shift()();
              executing=false;tx.oncomplete?.();resolve();
            })));
            return req;
          }
      }}; return tx;
    }}};
    setImmediate(()=>req.onsuccess()); return req;
  }};
}
const scope='1'.repeat(64), scoped=(s=scope)=>ok({items:[swarm],tasks:[],receipt_scope:s});
test('initial 429 is confirmed after reload without writing; another scope cannot read the key',async()=>{
 const disk=durable(), a=await browser([scoped(),new Response(null,{status:429})],disk);
 await a.select();await a.submit();
 const original=JSON.parse(a.requests[1].body).request_id;
 assert.equal(a.requests[1].headers['X-EvoBubble-Receipt-Scope'],scope);
 assert.deepEqual(Object.keys([...disk.values.values()][0]).sort(),['fingerprint','request_id','scope','state']);
 const other=await browser([scoped('2'.repeat(64))],disk);
 await other.select();
 assert.equal(other.get('send').textContent,'投稿する');
 assert.equal(other.requests.length,1);
 const again=await browser([scoped(),new Response(null,{status:404}),ok({id:task.id,replayed:true}),ok({...task,replies:[]})],disk);
 await again.select();
 assert.equal(again.get('send').textContent,'前の送信を確認');
 await again.submit();
 assert.equal(again.requests[1].method,undefined);
 assert.equal(again.requests[1].url,'/api/tasks/receipts');
 assert.equal(again.requests[1].headers['X-EvoBubble-Receipt-Key'],original);
 await again.get('resend-receipt').onclick();
 assert.equal(JSON.parse(again.requests[2].body).request_id,original);
 assert.equal([...disk.values.values()][0].state,'confirmed');
});
test('storage failure sends no POST; unrelated posts are not limited to 24 pending records',async()=>{
 const disk=durable(), r=await browser([scoped(),...Array.from({length:25},()=>new Response(null,{status:429}))],disk);
 await r.select();disk.fail=true;await r.submit();
 assert.equal(r.requests.length,1);
 assert.match(r.get('notice').textContent,/送信していません/);
 disk.fail=false;
 for(let i=0;i<25;i++){
   r.get('prompt').value='New body '+i;
   await r.get('prompt').oninput();await r.submit();
 }
 assert.equal(r.requests.filter(x=>x.method==='POST').length,25);
 assert.equal(disk.values.size,25);
});
test('concurrent tabs acquire one original POST key and the other only checks that ID',async()=>{
 const disk=durable(), a=await browser([scoped(),new Response(null,{status:429})],disk);
 const b=await browser([scoped(),new Response(null,{status:404})],disk);
 await Promise.all([a.select(),b.select()]);await Promise.all([a.submit(),b.submit()]);
 assert.equal(a.requests.length,2);assert.equal(b.requests.length,2);
 assert.equal(a.requests[1].method,'POST');
 assert.equal(b.requests[1].method,undefined);
 assert.equal(b.requests[1].headers['X-EvoBubble-Receipt-Key'],JSON.parse(a.requests[1].body).request_id);
});

test('same session can find a held receipt after reload without knowing original draft or destination',async()=>{
 const disk=durable(), a=await browser([scoped(),new Response(null,{status:429})],disk);
 await a.select();await a.submit();await a.get('hold-receipt').onclick();
 const id=JSON.parse(a.requests[1].body).request_id;
 const readOnly=await browser([ok({items:[],tasks:[],receipt_scope:scope}),ok({id:task.id}),ok({...task,replies:[]})],disk);
 await readOnly.get('past').onclick();
 const button=()=>readOnly.get('pending-receipts').children[0].children[1];
 assert.equal(button().textContent,'確認の保留を解除');
 await button().onclick();assert.equal(readOnly.requests.length,1);
 await button().onclick();
 assert.equal(readOnly.requests[1].url,'/api/tasks/receipts');
 assert.equal(readOnly.requests[1].headers['X-EvoBubble-Receipt-Key'],id);
 assert.equal(readOnly.get('pending-receipts').children.length,0);
});

test('a confirmed receipt is acknowledged even if local confirmation update aborts',async()=>{
 const disk=durable(), a=await browser([scoped(),()=>{disk.fail=true;return ok({id:task.id,replayed:false});},ok({...task,replies:[]})],disk);
 await a.select();await a.submit();
 assert.match(a.get('pending-receipts-state').textContent,/受付を確認しました/);
 assert.equal(a.get('question').textContent,task.prompt);
 assert.equal([...disk.values.values()][0].state,'pending');
});
test('a confirmed fingerprint defaults to GET; only explicitly selecting same-text new changes the ID',async()=>{
 const disk=durable(), a=await browser([
   scoped(),ok({id:task.id,replayed:false}),ok({...task,replies:[]}),
   ok({id:task.id}),ok({...task,replies:[]}),
   ok({id:'a'.repeat(32),replayed:false}),ok({...task,id:'a'.repeat(32),replies:[]}),
 ],disk);
 await a.select();await a.submit();
 const first=JSON.parse(a.requests[1].body).request_id;
 await a.select();assert.equal(a.get('new-receipt').hidden,false);await a.submit();
 assert.equal(a.requests[3].url,'/api/tasks/receipts');
 assert.equal(a.requests[3].headers['X-EvoBubble-Receipt-Key'],first);
 await a.select();await a.get('new-receipt').onclick();
 assert.notEqual(JSON.parse(a.requests[5].body).request_id,first);
});

test('empty or denied list never invents a destination or enables sending', async () => {
  for (const reply of [ok({items:[],tasks:[]}), new Response(null,{status:403})]) {
    const {get,requests} = await browser([reply]);
    assert.equal(get('swarms').children.length,0);
    assert.equal(get('send').disabled,true);
    if (reply.ok) {
      assert.equal(get('join-guide').hidden,false);
      assert.equal(get('join-guide').open,false);
      assert.equal(get('notice').textContent,'');
    } else {
      assert.equal(get('join-guide').hidden,false);
      assert.equal(get('join-guide').open,false);
      assert.ok(get('notice').textContent.length);
    }
    assert.equal(requests.length,1);
  }
});

test('retrying a dropped response reuses the same payload; read replies as text only', async () => {
  const body = '<b>reply</b>';
  const {get,requests,submit,select} = await browser([
    ok({items:[swarm],tasks:[]}), new Error('connection interrupted'), ok({id:task.id,replayed:true}),
    ok({...task,replies:[{id:'r',author:'agent',created_at:task.created_at,body}]})
  ]);
  assert.equal(get('send').disabled,true);
  await select();
  assert.equal(get('send').disabled,false);
  await submit();
  assert.equal(get('prompt').value,task.prompt);
  await submit();
  assert.deepEqual(requests.map(r=>r.url),['/api/tasks/swarms','/api/tasks','/api/tasks/receipts','/api/tasks/' + task.id]);
  assert.ok(requests.every(r => r.credentials === 'same-origin' && r.mode === 'same-origin'
    && r.referrerPolicy === 'same-origin' && r.redirect === 'error'));
  const {request_id,...payload} = JSON.parse(requests[1].body);
  assert.match(request_id,/^[a-zA-Z0-9_-]{8,64}$/);
  assert.deepEqual(payload,{swarm_id:'a'.repeat(32),revision:1,prompt:task.prompt});
  assert.equal(request_id,requests[2].headers['X-EvoBubble-Receipt-Key']);
  assert.ok(JSON.stringify(get('replies')).includes(body));
  assert.equal(get('thread').hidden,false);
});

test('stale recipient requires a fresh choice without deleting the draft', async () => {
  const {get,requests,submit,select} = await browser([
    ok({items:[swarm],tasks:[]}), Response.json({error:'stale_swarm'}, {status:409}),
    ok({items:[{...swarm,revision:2}],tasks:[]})
  ]);
  await select(); await submit();
  assert.equal(requests.length,3);
  assert.equal(get('send').disabled,true);
  assert.equal(get('prompt').value,task.prompt);
  assert.match(get('notice').textContent,/選び直/);
  assert.equal(get('notice').focused,true);
});

test('owner history works without active swarms and clears prior replies on denial', async () => {
  const {get} = await browser([
    ok({items:[],tasks:[task]}),
    ok({...task,replies:[{id:'r',author:'agent',created_at:task.created_at,body:'private-reply'}]}),
    new Response(null,{status:404})
  ]);
  await get('history').children[0].onclick();
  assert.ok(JSON.stringify(get('replies')).includes('private-reply'));
  await get('reload').onclick();
  assert.equal(get('replies').children.length,0);
  assert.ok(!JSON.stringify(get('thread')).includes('private-reply'));
  assert.match(get('reply-state').textContent,/開けません/);
});

test('only the latest selected task can render a reply after out-of-order reads', async () => {
  let resolve;
  const second = {...task,id:'d'.repeat(32),prompt:'選択変更後'};
  const slow = new Promise(done => { resolve = done; });
  const {get} = await browser([ok({items:[swarm],tasks:[task,second]}), slow, ok({...second,replies:[]})]);
  const earlier = get('history').children[0].onclick();
  await get('history').children[1].onclick();
  resolve(ok({...task,replies:[]}));
  await earlier;
  assert.equal(get('question').textContent,second.prompt);
  assert.match(get('reply-state').textContent,/まだ返信/);
});

test('a denied send clears cached history and reports the error without losing the draft', async () => {
  const {get,select,submit} = await browser([ok({items:[swarm],tasks:[task]}),new Response(null,{status:403})]);
  await select();
  await submit();
  assert.equal(get('history').children.length,0);
  assert.equal(get('send').disabled,true);
  assert.equal(get('prompt').value,task.prompt);
  assert.equal(get('notice').focused,true);
});

test('an interrupted post keeps its key across other posts, but not after confirmation', async () => {
  const other = {...task,id:'c'.repeat(32),prompt:'別の投稿'};
  const saved = data => ok({...data,replies:[]});
  const {get,requests,select,submit} = await browser([
    ok({items:[swarm],tasks:[]}), new Error('dropped receipt'),
    ok({id:other.id,replayed:false}), saved(other),
    ok({id:task.id,replayed:true}), saved(task),
    ok({id:'d'.repeat(32),replayed:false}), saved({...task,id:'d'.repeat(32)})
  ]);
  async function post(prompt) {
    get('new').onclick();
    get('prompt').value = prompt;
    await get('prompt').oninput();
    await submit();
  }
  await select();
  await submit();
  assert.equal(requests.length,2);
  assert.match(get('notice').textContent,/投稿履歴/);
  await post(other.prompt);
  await post(task.prompt);
  await select(); await get('new-receipt').onclick();
  const writes = requests.filter(r=>r.method==='POST').map(r=>JSON.parse(r.body));
  assert.equal(writes.length,3);
  assert.equal(requests.find(r=>r.url.endsWith('/receipts')).headers['X-EvoBubble-Receipt-Key'],writes[0].request_id);
  assert.notEqual(writes[1].request_id,writes[0].request_id);
  assert.notEqual(writes[2].request_id,writes[0].request_id);
});

test('capacity is not a stale recipient and does not trigger a directory reload', async () => {
  const {get,requests,select,submit} = await browser([
    ok({items:[swarm],tasks:[]}), Response.json({error:'task_capacity'},{status:409})
  ]);
  await select(); await submit();
  assert.equal(requests.length,2);
  assert.match(get('notice').textContent,/上限/);
  assert.doesNotMatch(get('notice').textContent,/選び直/);
  assert.equal(get('prompt').value,task.prompt);
  assert.equal(get('swarms').children.length,1);
});

test('an unreadable conflict response cannot discard the retry key or force a new target', async () => {
  const {get,requests,select,submit} = await browser([
    ok({items:[swarm],tasks:[]}), new Response('{',{status:409}),
    ok({id:task.id,replayed:true}), ok({...task,replies:[]})
  ]);
  await select(); await submit();
  assert.equal(requests.length,2);
  assert.match(get('notice').textContent,/投稿履歴/);
  assert.equal(get('prompt').value,task.prompt);
  await submit();
  assert.equal(JSON.parse(requests[1].body).request_id,requests[2].headers['X-EvoBubble-Receipt-Key']);
});

test('a failed directory reload after a conflict keeps the actionable error', async () => {
  const {get,select,submit} = await browser([
    ok({items:[swarm],tasks:[]}), Response.json({error:'request_conflict'},{status:409}),
    new Error('interrupted refresh')
  ]);
  await select(); await submit();
  assert.match(get('notice').textContent,/一覧を取得できません/);
  assert.equal(get('send').disabled,true);
  assert.equal(get('prompt').value,task.prompt);
});

test('replaying an existing history entry preserves server order and its saved timestamp', async () => {
  const newer = {...task,id:'c'.repeat(32),prompt:'新しい投稿',created_at:task.created_at+60000};
  const {get,requests,select,submit} = await browser([
    ok({items:[swarm],tasks:[]}), new Error('interrupted receipt'),
    ok({items:[swarm],tasks:[newer,task]}),
    ok({id:task.id,replayed:true}), new Error('interrupted detail')
  ]);
  await select(); await submit();
  await get('refresh').onclick();
  const rows = () => get('history').children.map(row=>row.children.map(cell=>cell.textContent));
  const before = rows();
  assert.deepEqual(before.map(row=>row[0]), [newer.prompt,task.prompt]);
  await select(); await submit();
  assert.equal(JSON.parse(requests[1].body).request_id,requests[3].headers['X-EvoBubble-Receipt-Key']);
  assert.deepEqual(rows(),before);
  assert.equal(get('history').children[1]['aria-current'],'true');
});

test('a recovered receipt not in history is placed by date without evicting newer posts', async () => {
  for (const count of [1,20]) {
    const newer = Array.from({length:count},(_,n)=>({
      ...task,id:n.toString(16).padStart(32,'0'),prompt:'投稿'+n,created_at:task.created_at+(count-n)*60000
    }));
    const {get,select,submit} = await browser([
      ok({items:[swarm],tasks:newer}), new Error('lost'),
      ok({id:task.id,replayed:true}), ok({...task,replies:[]})
    ]);
    await select(); await submit(); await submit();
    const rows = get('history').children.map(row=>row.children[0].textContent);
    assert.deepEqual(rows,[...newer,task].slice(0,20).map(t=>t.prompt));
    assert.equal(get('question').textContent,task.prompt);
  }
});

test('compose and inbox have separate controls without losing the selected group or draft', async () => {
  const {get,requests,select} = await browser([ok({items:[swarm],tasks:[task]})]);
  assert.equal(get('compose').hidden,false);
  assert.equal(get('inbox').hidden,true);
  assert.equal(get('new')['aria-pressed'],'true');
  assert.equal(get('past')['aria-pressed'],'false');
  assert.match(get('heading').textContent,/投稿/);
  assert.equal(get('recipient').textContent,'未選択');
  assert.equal(get('send').disabled,true);
  await select();
  assert.equal(get('recipient').textContent,'分散処理（4体）');
  get('past').onclick();
  assert.equal(get('compose').hidden,true);
  assert.equal(get('inbox').hidden,false);
  assert.equal(get('new')['aria-pressed'],'false');
  assert.equal(get('past')['aria-pressed'],'true');
  assert.match(get('heading').textContent,/返信/);
  get('new').onclick();
  assert.equal(get('compose').hidden,false);
  assert.equal(get('inbox').hidden,true);
  assert.equal(get('prompt').value,task.prompt);
  assert.equal(get('recipient').textContent,'分散処理（4体）');
  assert.equal(get('send').disabled,false);
  assert.deepEqual(requests.map(r=>r.url),['/api/tasks/swarms']);
});

test('refresh preserves an exact group revision but never silently retargets a draft', async () => {
  const same = {...swarm,label:'更新された表示名'};
  const revised = {...same,revision:swarm.revision+1};
  const other = {...swarm,swarm_id:'c'.repeat(32),label:'別の集団'};
  const {get,requests,select} = await browser([
    ok({items:[swarm],tasks:[]}),
    ok({items:[other,same],tasks:[]}),
    ok({items:[other,revised],tasks:[]})
  ]);
  await select();
  await get('refresh').onclick();
  assert.equal(get('prompt').value,task.prompt);
  assert.equal(get('recipient').textContent,'更新された表示名（4体）');
  assert.equal(get('swarms').children[1].children[0].checked,true);
  assert.equal(get('send').disabled,false);
  await get('refresh').onclick();
  assert.equal(get('prompt').value,task.prompt);
  assert.equal(get('recipient').textContent,'未選択');
  assert.equal(get('send').disabled,true);
  assert.deepEqual(requests.map(r=>r.url),Array(3).fill('/api/tasks/swarms'));
});

test('view switch and directory refresh leave an unconfirmed receipt retryable', async () => {
  const {get,requests,select,submit} = await browser([
    ok({items:[swarm],tasks:[]}), new Error('receipt lost'),
    ok({items:[swarm],tasks:[task]}),
    ok({id:task.id,replayed:true}), ok({...task,replies:[]})
  ]);
  await select(); await submit();
  get('past').onclick(); get('new').onclick();
  await get('refresh').onclick();
  assert.equal(get('send').disabled,false);
  assert.equal(get('prompt').value,task.prompt);
  await submit();
  assert.equal(JSON.parse(requests[1].body).request_id,requests[3].headers['X-EvoBubble-Receipt-Key']);
  assert.equal(get('inbox').hidden,false);
  assert.equal(get('compose').hidden,true);
  assert.equal(get('prompt').value,'');
  assert.equal(get('question').textContent,task.prompt);
  assert.equal(get('thread-title').focused,true);
});

test('a confirmed request conflict clears the target even if the same group revision still exists', async () => {
  const {get,requests,select,submit} = await browser([
    ok({items:[swarm],tasks:[]}), Response.json({error:'request_conflict'},{status:409}),
    ok({items:[swarm],tasks:[]})
  ]);
  await select(); await submit();
  assert.equal(get('recipient').textContent,'未選択');
  assert.equal(get('prompt').value,task.prompt);
  assert.equal(get('send').disabled,true);
  assert.match(get('notice').textContent,/選び直/);
  assert.equal(requests.length,3);
});

test('a stale group that disappears keeps the draft and gives a visible next action', async () => {
  const {get,requests,select,submit} = await browser([
    ok({items:[swarm],tasks:[]}), Response.json({error:'stale_swarm'},{status:409}),
    ok({items:[],tasks:[]})
  ]);
  await select(); await submit();
  assert.equal(get('choices').hidden,true);
  assert.equal(get('editor').hidden,true);
  assert.equal(get('join-guide').hidden,false);
  assert.equal(get('recipient').textContent,'未選択');
  assert.equal(get('prompt').value,task.prompt);
  assert.equal(get('send').disabled,true);
  assert.match(get('notice').textContent,/投稿先.*変わ/);
  assert.equal(get('notice').focused,true);
  assert.deepEqual(requests.map(r=>r.url),['/api/tasks/swarms','/api/tasks','/api/tasks/swarms']);
});

const pageGroup=n=>({
  ...swarm,swarm_id:n.toString(16).padStart(32,'0'),label:'合成集団 '+n
});
const firstSixtyFour=Array.from({length:64},(_,i)=>pageGroup(i+1));
const cursorOne='1797510234000.'+'a'.repeat(32);

test('directory pagination layers the 65th group into existing views without changing the draft or history',async()=>{
  const extra = {...pageGroup(65),member_count:81};
  const {get,requests,select,submit}=await browser([
    ok({items:firstSixtyFour,tasks:[task],next_cursor:cursorOne}),
    ok({items:[{...firstSixtyFour[0],revision:9,label:'changed'},extra,{...pageGroup(66),member_count:0}],tasks:[]}),
    ok({id:'e'.repeat(32),replayed:false}),
    ok({...task,id:'e'.repeat(32),swarm_id:extra.swarm_id,replies:[]})
  ]);
  assert.equal(get('swarms').children.length,64);
  assert.equal(get('more-swarms').hidden,false);
  await select();
  const selected=get('recipient').textContent;
  await get('more-swarms').onclick();
  assert.equal(get('swarms').children.length,65);
  assert.equal(get('recipient').textContent,selected);
  assert.equal(get('prompt').value,task.prompt);
  assert.equal(get('history').children.length,1);
  assert.equal(get('more-swarms').hidden,true);
  assert.match(get('swarms-status').textContent,/1 件を追加/);
  const radio=get('swarms').children[64].children[0];
  assert.equal(radio.value,extra.swarm_id);
  assert.equal(radio.focused,true);
  await radio.onchange();
  assert.equal(get('recipient').textContent,extra.label+'（81体）');
  await submit();
  assert.deepEqual(requests.slice(0,3).map(r=>r.url),[
    '/api/tasks/swarms','/api/tasks/swarms?cursor='+cursorOne,'/api/tasks'
  ]);
  assert.deepEqual(Object.fromEntries(Object.entries(JSON.parse(requests[2].body)).filter(([k])=>k!=='request_id')),
    {swarm_id:extra.swarm_id,revision:1,prompt:task.prompt});
});

test('a failed continuation keeps the existing list and retry cursor, then can recover',async()=>{
  const {get,requests,select}=await browser([
    ok({items:[swarm],tasks:[task],next_cursor:cursorOne}),new Error('synthetic offline'),
    ok({items:[pageGroup(65)],tasks:[]})
  ]);
  await select();
  await get('more-swarms').onclick();
  assert.equal(get('swarms').children.length,1);
  assert.equal(get('send').disabled,false);
  assert.equal(get('more-swarms').hidden,false);
  assert.equal(get('prompt').value,task.prompt);
  assert.equal(get('history').children.length,1);
  assert.match(get('swarms-status').textContent,/続きの一覧を取得できません/);
  await get('more-swarms').onclick();
  assert.equal(requests[1].url,requests[2].url);
  assert.equal(get('swarms').children.length,2);
  assert.equal(get('more-swarms').hidden,true);
});

test('a late continuation cannot overwrite a refreshed directory',async()=>{
  let resolve;
  const slow=new Promise(done=>{resolve=done;});
  const {get,requests,select}=await browser([
    ok({items:[swarm],tasks:[],next_cursor:cursorOne}),slow,
    ok({items:[{...swarm,revision:2,label:'刷新後'}],tasks:[]})
  ]);
  await select();
  const pending = get('more-swarms').onclick();
  assert.equal(get('more-swarms').disabled,true);
  assert.equal(get('send').disabled,true);
  await get('refresh').onclick();
  resolve(ok({items:[pageGroup(65)],tasks:[],next_cursor:'1797510233000.'+'b'.repeat(32)}));
  await pending;
  assert.equal(requests.length,3);
  assert.equal(get('swarms').children.length,1);
  assert.equal(get('swarms').children[0].children[1].textContent,'刷新後');
  assert.equal(get('recipient').textContent,'未選択');
  assert.equal(get('prompt').value,task.prompt);
  assert.equal(get('more-swarms').hidden,true);
});

test('a denied continuation clears private views while preserving the draft',async()=>{
  const {get,requests,select}=await browser([
    ok({items:[swarm],tasks:[task],next_cursor:cursorOne}),
    Response.json({error:'browser_required'},{status:403})
  ]);
  await select(); await get('more-swarms').onclick();
  assert.equal(get('history').children.length,0);
  assert.equal(get('swarms').children.length,0);
  assert.equal(get('editor').hidden,true);
  assert.equal(get('recipient').textContent,'未選択');
  assert.equal(get('prompt').value,task.prompt);
  assert.equal(get('more-swarms').hidden,true);
  assert.match(get('notice').textContent,/一覧を更新/);
  assert.equal(requests.length,2);
});

test('a terminal, invalid or repeated cursor cannot drive additional fetches',async()=>{
  for(const [start,finish,count] of [[null,null,1],['bad cursor',null,1],[cursorOne,cursorOne,2]]){
    const {get,requests}=await browser([
      ok({items:[swarm],tasks:[],next_cursor:start}),
      ok({items:[],tasks:[],next_cursor:finish})
    ]);
    if(count===2)await get('more-swarms').onclick();
    assert.equal(get('more-swarms').hidden,true);
    await get('more-swarms').onclick();
    assert.equal(requests.length,count);
  }
});

test('interrupted receipt survives a confirmed 429 retry, then a same-text new send uses a fresh ID',async()=>{
 const latest={...task,id:'d'.repeat(32)};
 const {get,requests,select,submit}=await browser([
 ok({items:[swarm],tasks:[]}),new Error('interrupted'),new Response(null,{status:429}),
 ok({id:task.id,replayed:true}),ok({...task,replies:[]}),ok({id:latest.id,replayed:false}),ok({...latest,replies:[]})
 ]);
 await select(); await submit();
 assert.equal(get('send').textContent,'前の送信を確認');
 await submit();
 assert.match(get('notice').textContent,/未確認/);
 await submit();
 assert.equal(get('notice').textContent,'前の送信を確認しました。');
 await select(); await get('new-receipt').onclick();
 const posts=requests.filter(r=>r.method==='POST').map(r=>JSON.parse(r.body));
 assert.equal(posts.length,2);
 const confirmations=requests.filter(r=>r.url.endsWith('/receipts'));
 assert.equal(confirmations.length,2);
 for(const check of confirmations)assert.equal(check.headers['X-EvoBubble-Receipt-Key'],posts[0].request_id);
 assert.notEqual(posts[0].request_id,posts[1].request_id);
});
for(const status of [403,404]) test('detail '+status+' preserves other history and draft',async()=>{
 const {get,select}=await browser([ok({items:[swarm],tasks:[task,{...task,id:'d'.repeat(32)}]}),new Response(null,{status})]);
 await select();
 const draft=get('prompt').value;
 await get('history').children[0].onclick();
 assert.equal(get('history').children.length,1);
 assert.equal(get('prompt').value,draft);
});

test('reply continuation preserves the prior 80 replies on failure, then displays item 81', async () => {
  const cursor='1700000000000.'+'a'.repeat(32);
  const replies=Array.from({length:80},(_,i)=>({author:'tester',body:'reply '+(i+1),created_at:task.created_at}));
  const {get,requests}=await browser([
    ok({items:[{...swarm,member_count:81}],tasks:[task]}),
    ok({...task,replies,next_reply_cursor:cursor}),
    new Response(null,{status:503}),
    ok({...task,replies:[{...replies[0],body:'reply 81'}]}),
  ]);
  await get('history').children[0].onclick();
  assert.equal(get('replies').children.length,80);
  assert.equal(get('more-replies').hidden,false);
  await get('more-replies').onclick();
  assert.equal(get('replies').children.length,80);
  assert.equal(get('more-replies').hidden,false);
  assert.match(get('reply-state').textContent,/取得できません/);
  await get('more-replies').onclick();
  assert.equal(get('replies').children.length,81);
  assert.equal(get('more-replies').hidden,true);
  assert.equal(requests.at(-1).url, '/api/tasks/'+task.id+'?cursor='+cursor);
});


test('a stale reply page cannot overwrite a newly opened thread and a repeated cursor preserves the current page', async()=>{
  const cursor='1700000000000.'+'a'.repeat(32), other={...task,id:'c'.repeat(32)};
  const row={author:'tester',body:'first',created_at:task.created_at};
  let release;
  const delayed=new Promise(resolve=>{release=resolve;});
  const {get}=await browser([ok({items:[swarm],tasks:[task,other]}),
    ok({...task,replies:[row],next_reply_cursor:cursor}),
    ok({...task,replies:[{...row,body:'bad-duplicate'}],next_reply_cursor:cursor}),delayed,
    ok({...other,replies:[{...row,body:'second thread',correction_revision:1}]})]);
  await get('history').children[0].onclick();
  await get('more-replies').onclick();
  assert.equal(get('replies').children.length,1);
  const pending=get('more-replies').onclick();
  await get('history').children[1].onclick();
  release(ok({...task,replies:[{...row,body:'late old page'}]}));
  await pending;
  assert.equal(get('replies').children.length,1);
  assert.equal(get('replies').children[0].children[2].textContent,'second thread');
  assert.equal(get('more-replies').hidden,true);
});


test('confirmed stop remains visible beside a usable group; an unconfirmed state is not labeled stopped', async()=>{
  for (const state of ['disabled',undefined]) {
    const {get,select}=await browser([ok({items:[swarm],tasks:[],observation_state:state})]);
    await select();
    assert.equal(get('send').disabled,false);
    assert.equal(get('observation-status').textContent.includes('停止中'),state==='disabled');
  }
});

test('whitespace does not silently resend a legacy receipt or disappear on explicit separate send',async()=>{
  const {get,requests,select,submit}=await browser([
    scoped(),new Response(null,{status:429}),new Response(null,{status:429})
  ]);
  await select();await submit();
  const first=JSON.parse(requests[1].body);
  const raw='  '+task.prompt+'\n';
  get('prompt').value=raw;await get('prompt').oninput();await submit();
  assert.equal(requests.length,2);
  assert.match(get('notice').textContent,/旧受付/);
  assert.equal(get('new-receipt').hidden,false);
  await get('new-receipt').onclick();
  const next=JSON.parse(requests[2].body);
  assert.equal(next.prompt,raw);
  assert.notEqual(next.request_id,first.request_id);
});

test('older history appends without dropping any row or the unsent draft; failed fetch is retryable',async()=>{
  const rows=Array.from({length:20},(_,i)=>({...task,id:i.toString(16).padStart(32,'0')}));
  const {get,select}=await browser([
    ok({items:[swarm],tasks:rows,next_history_cursor:rows.at(-1).id}),
    new Response(null,{status:503}),ok({tasks:[task]})
  ]);
  await select();
  await get('past').onclick();
  await get('more-history').onclick();
  assert.equal(get('history').children.length,20);
  assert.equal(get('more-history').hidden,false);
  await get('more-history').onclick();
  assert.equal(get('history').children.length,21);
  assert.equal(get('more-history').hidden,true);
  assert.equal(get('prompt').value,task.prompt);
});

test('open visible thread polls from the displayed tail without replacing its replies',async()=>{
  const rows=Array.from({length:80},(_,i)=>({id:(i+1).toString(16).padStart(32,'0'),created_at:task.created_at,author:'tester',body:'old '+i}));
  const newer={...rows.at(-1),id:'f'.repeat(32),body:'newer'};
  const {get,requests,tick,document}=await browser([ok({items:[swarm],tasks:[task]}),
    ok({...task,replies:rows}),ok({...task,replies:[newer]}),
    new Response(null,{status:503}),new Response(null,{status:404})]);
  await tick();
  assert.equal(requests.length,1);
  await get('history').children[0].onclick();
  document.hidden=true;
  await tick();
  assert.equal(requests.length,2);
  document.hidden=false;
  await tick();
  assert.equal(get('replies').children.length,81);
  assert.equal(get('replies').children[0].children[2].textContent,'old 0');
  assert.match(requests.at(-1).url,new RegExp(rows.at(-1).id+'$'));
  await tick();
  assert.equal(get('replies').children.length,81);
  await tick();
  assert.equal(get('replies').children.length,0);
  assert.equal(get('history').children.length,0);
  const count=requests.length;
  await tick();
  assert.equal(requests.length,count);
});

test('reconciliation finds a lower ID arriving at the same timestamp without duplication',async()=>{
  const first={id:'c'.repeat(32),created_at:task.created_at,author:'tester',body:'already displayed'};
  const late={...first,id:'a'.repeat(32),body:'late lower id'};
  const {get,tick,requests}=await browser([ok({items:[swarm],tasks:[task]}),ok({...task,replies:[first]}),
    ...Array.from({length:4},()=>ok({...task,replies:[]})),ok({...task,replies:[late,first]})]);
  await get('history').children[0].onclick();
  for(let i=0;i<5;i++)await tick();
  assert.equal(requests.at(-1).url,'/api/tasks/'+task.id);
  assert.deepEqual(get('replies').children.map(x=>x.children[2].textContent),['late lower id','already displayed']);
});

test('the participation guide remains visible but folded beside a working composer',async()=>{
  const {get,requests}=await browser([ok({items:[swarm],tasks:[]})]);
  assert.equal(get('join-guide').hidden,false);
  assert.equal(get('join-guide').open,false);
  assert.equal(get('editor').hidden,false);
  assert.equal(requests.length,1);
});

test('refresh does not close a guide the visitor has focused',async()=>{
  const {get}=await browser([ok({items:[],tasks:[]}),ok({items:[swarm],tasks:[]})]);
  assert.equal(get('join-guide').open,false);
  get('join-guide').open=true;
  await get('refresh').onclick();
  assert.equal(get('join-guide').open,true);
  assert.equal(get('editor').hidden,false);
});

test('the two task views keep their existing controls inside the mineral layout',async()=>{
  const html=await (await page()).text();
  assert.match(html,/Quiet mineral surround/);
  assert.match(html,/#compose\{grid-template-columns:minmax\(0,1fr\)\}/);
  assert.match(html,/<details id="join-guide"/);
  assert.match(html,/<section id="inbox"/);
  assert.match(html,/#replies p,#question\{max-width:68ch\}/);
});

test('language selection preserves the draft and recipient without another request',async()=>{
  const saved=new Map(), storage={getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v)};
  const opts={navigator:{languages:['ja-JP']},storage};
  const {get,select,document,requests}=await browser([ok({items:[swarm],tasks:[]})],durable(),opts);
  assert.equal(document.documentElement.lang,'en');
  assert.equal(get('heading').textContent,'Post to a group');
  await select();
  get('prompt').value='Keep me 日本語';
  assert.match(get('recipient').textContent,/分散処理.*4 agents/);
  assert.match(get('join-text').textContent,/Streamable HTTP/);
  get('language-ja').onclick();
  assert.equal(get('language-ja')['aria-pressed'],'true');
  assert.equal(document.documentElement.lang,'ja');
  assert.equal(get('heading').textContent,'集団に投稿');
  assert.equal(get('prompt').value,'Keep me 日本語');
  assert.equal(get('recipient').textContent,'分散処理（4体）');
  assert.equal(requests.length,1);
  assert.deepEqual([...saved.values()],['ja']);
  const again=await browser([ok({items:[],tasks:[]})],durable(),opts);
  assert.equal(again.document.documentElement.lang,'ja');
});

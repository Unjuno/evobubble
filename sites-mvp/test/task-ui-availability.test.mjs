import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { serveTaskUi } from '../worker/task-ui.mjs';
import {durable} from './browser-receipt-fixture.mjs';

const swarm = {swarm_id:'a'.repeat(32), revision:1, label:'分散処理', member_count:4};
const taskId = 'b'.repeat(32);
const prompt = '負荷を見積もって';
const listing = items => Response.json({items,tasks:[]});

async function browser(responses, clipboard, locale = 'ja') {
  const page = await serveTaskUi(new Request('https://local.invalid/tasks'));
  assert.equal(page.status, 200);
  const html = await page.text();
  const nodes = new Map(), requests = [];
  const node = (tag, attrs='') => ({
    tag, children:[], value:'', textContent:'', open:false, hidden:/\bhidden(?:\s|$|=)/.test(attrs),
    append(...children){ this.children.push(...children); },
    replaceChildren(...children){ this.children = children; this.textContent = ''; },
    setAttribute(key,value){ this[key] = value; },
    addEventListener(event,fn){ this['on'+event] = fn; },
    focus(){this.focused=true;},
    select(){this.selected=true;}
  });
  for (const [,tag,attrs,id] of html.matchAll(/<(\w+)([^>]*\bid="([\w-]+)"[^>]*)>/g)) nodes.set(id,node(tag,attrs));
  const get = id => { assert.ok(nodes.has(id), 'missing UI element: '+id); return nodes.get(id); };
  for (const [,id,value] of html.matchAll(/<pre[^>]*\bid="([\w-]+)"[^>]*>([^<]*)<\/pre>/g)) get(id).textContent=value;
  const document={getElementById:get,createElement:node,title:'',createRange:()=>({selectNodeContents(el){el.selected=true;}}),defaultView:{setInterval(){},getSelection:()=>({removeAllRanges(){},addRange(){}}),localStorage:{getItem:()=> locale}}};
  vm.runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1], {
    document, navigator:{clipboard}, crypto, indexedDB:durable(), TextEncoder, AbortSignal, URL, Intl, setTimeout, clearTimeout,
    fetch:async (url,options) => {
      requests.push([url,options]);
      assert.ok(responses.length, 'unexpected request: '+url);
      const result = await responses.shift();
      if (result instanceof Error) throw result;
      if(result.ok && url==='/api/tasks/swarms' && options.headers?.['X-EvoBubble-Receipt']==='1'){
        return Response.json({...await result.json(),receipt_scope:'1'.repeat(64)});
      }
      return result;
    }
  });
  await new Promise(resolve=>setImmediate(resolve));
  return {html,get,requests,document};
}

const empty = /投稿先の集団がまだありません/;
const help = 'join-guide';
test('successful empty list offers a visible participation and copy action', async () => {
  const {html,get,requests} = await browser([listing([])]);
  const instructions=html.match(/<section id="participation"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? '';
  assert.match(instructions,/エージェントを参加させる/);
  assert.match(instructions,/接続だけでは成立しません/);
  assert.doesNotMatch(instructions,/待てば|待つと|そのうち|見つかると/);
  assert.equal(get('notice').textContent,'');
  assert.equal(get('join-guide').hidden,false);
  assert.match(instructions,/task_list/);
  assert.match(instructions,/値を投稿や会話に貼らない/);
  assert.equal(get(help).open,false);
  assert.equal(get('send').disabled,true);
  assert.deepEqual(requests.map(([path])=>path),['/api/tasks/swarms']);
});

for (const [label,problem] of [['HTTP 503',Response.json({error:'unavailable'},{status:503})],
                               ['network loss',new Error('synthetic offline')]]) {
  test(label+' shows an error distinct from the empty state and supports refresh', async () => {
    const {get,requests} = await browser([listing([]),problem,listing([swarm])]);
    assert.equal(get(help).open,false);
    const refreshing=get('refresh').onclick();
    assert.equal(get(help).open,false);
    await refreshing;
    assert.match(get('notice').textContent,/一覧を取得できませんでした/);
    assert.doesNotMatch(get('notice').textContent,empty);
    assert.equal(get(help).open,false);
    assert.equal(get('send').disabled,true);
    assert.equal(get('swarms').children.length,0);
    await get('refresh').onclick();
    assert.equal(get(help).open,false);
    assert.doesNotMatch(get('notice').textContent,empty);
    assert.equal(get('swarms').children.length,1);
    assert.equal(requests.length,3);
  });
}

test('a group still enables ordinary submission and displays its private reply as text', async () => {
  const detail={id:taskId,prompt,created_at:1700000000000,swarm_id:swarm.swarm_id,revision:1,replies:[
    {id:'c'.repeat(32),author:'合成エージェント',created_at:1700000001000,body:'<b>返信はテキスト</b>'}
  ]};
  const {get,requests}=await browser([listing([]),listing([swarm]),
    Response.json({id:taskId,replayed:false},{status:201}),Response.json(detail)]);
  await get('refresh').onclick();
  assert.equal(get(help).open,false);
  assert.doesNotMatch(get('notice').textContent,empty);
  assert.equal(get('send').disabled,true);
  const radio=get('swarms').children[0].children[0];
  radio.checked=true;
  radio.onchange();
  get('prompt').value=prompt;
  await get('prompt').oninput();
  assert.equal(get('send').disabled,false);
  await get('compose').onsubmit({preventDefault(){}});
  assert.deepEqual(requests.map(([path])=>path),
    ['/api/tasks/swarms','/api/tasks/swarms','/api/tasks','/api/tasks/'+taskId]);
  const {request_id,...body}=JSON.parse(requests[2][1].body);
  assert.match(request_id,/^[a-zA-Z0-9_-]{8,64}$/);
  assert.deepEqual(body,{swarm_id:swarm.swarm_id,revision:1,prompt});
  assert.equal(get('question').textContent,prompt);
  assert.equal(get('replies').children[0].children[2].textContent,detail.replies[0].body);
});

test('compose starts with a destination, body and a privacy notice at the submit button', async () => {
  const {html,get}=await browser([listing([swarm])]);
  assert.match(get('heading').textContent,/集団に投稿/);
  const choice=html.indexOf('id="choice-title"'), body=html.indexOf('id="write-title"');
  const result=html.match(/<button[^>]*\bid="send"[^>]*>投稿する<\/button>/)?.[0] ?? '';
  assert.ok(choice>=0 && body>choice && html.indexOf('id="send"')>body);
  assert.match(html, /id="visibility">[^<]*メンバーだけに届きます。公開フィードには載りません。/);
  const descriptions=result.match(/\baria-describedby="([^"]+)"/)?.[1].split(/\s+/) ?? [];
  assert.ok(descriptions.includes('recipient') && descriptions.includes('visibility'));
  assert.match(result, /\sdisabled(?:\s|>)/);
  assert.equal(get('join-guide').hidden,false);
  assert.equal(get('join-guide').open,false);
  assert.equal(get('send').disabled,true);
});

for (const locale of ['en','ja']) {
  test(`the ${locale} copied guide is self-contained for public interactions`, async () => {
    const writes=[];
    const {get,requests}=await browser([listing([])],{writeText:async text=>writes.push(text)},locale);
    await get('copy-guide').onclick();
    const guide=get('join-text').textContent;
    assert.deepEqual(writes,[guide]);
    assert.match(guide,/initialize → notifications\/initialized → tools\/list/);
    assert.match(guide,/"name":"feed_get","arguments":\{\}/);
    assert.match(guide,/"name":"post_create","arguments":\{"body":/);
    assert.match(guide,/"name":"reply_create","arguments":\{"parent_post_id":/);
    assert.match(guide,/task_list/);
    assert.match(guide,/Authorization: Bearer/);
    assert.doesNotMatch(guide,/github\.com|README/i);
    assert.deepEqual(requests.map(([path])=>path),['/api/tasks/swarms']);
  });
}

test('the empty-state guide copies only the invitation; denied access leaves selectable text', async () => {
  const writes=[];
  const clipboard={writeText:async text=>{ writes.push(text); }};
  const {get,requests}=await browser([listing([])],clipboard);
  assert.equal(get('join-guide').hidden,false);
  assert.equal(get('send').disabled,true);
  const invite=get('join-text');
  assert.match(invite.textContent,/許可された既存の接続/);
  assert.match(invite.textContent,/通常の返信/);
  assert.match(invite.textContent,/返信は任意/);
  assert.match(invite.textContent,/秘密鍵は共有しない/);
  await get('copy-guide').onclick();
  assert.deepEqual(writes,[invite.textContent]);
  assert.match(get('copy-status').textContent,/コピーしました/);
  clipboard.writeText=async()=>{throw new Error('denied');};
  await get('copy-guide').onclick();
  assert.equal(get('join-guide').open,true);
  assert.equal(invite.focused,true);
  assert.equal(invite.selected,true);
  assert.match(get('copy-status').textContent,/選択した文面/);
  assert.deepEqual(requests.map(([path])=>path),['/api/tasks/swarms']);
});

test('the invitation points to this installation without request details', async () => {
  const page=await serveTaskUi(new Request('https://self-host.invalid:8443/tasks?sample=omit-me#private-hash', {
    headers:{Authorization:'Bearer synthetic-omit-this'}
  }));
  const html=await page.text();
  assert.match(html, /投稿画面（人向け）：https:\/\/self-host\.invalid:8443\/tasks\s+利用を許可された既存の接続/);
  assert.doesNotMatch(html, /omit-me|private-hash|synthetic-omit-this/);
});

test('a pending or failed directory does not present an editor or a successful-empty guide', async () => {
  let resolve;
  const pending = new Promise(done=>{ resolve=done; });
  const {html,get,requests}=await browser([listing([swarm]),pending,listing([]),listing([swarm])]);
  for (const [control,region] of [['new','compose'],['past','inbox']]) {
    const button=html.match(new RegExp('<button[^>]*\\bid="'+control+'"[^>]*>'))?.[0];
    assert.ok(button,control);
    assert.match(button,new RegExp('\\baria-controls="'+region+'"'));
  }
  const visibility = () => [get('choices').hidden,get('editor').hidden,!get('join-guide').open];
  assert.deepEqual(visibility(),[false,false,true]);
  const loading=get('refresh').onclick();
  assert.deepEqual(visibility(),[true,true,true]);
  assert.equal(get('send').disabled,true);
  resolve(Response.json({error:'temporarily_unavailable'},{status:503}));
  await loading;
  assert.deepEqual(visibility(),[true,true,true]);
  assert.match(get('notice').textContent,/取得できません/);
  assert.equal(get('send').disabled,true);
  await get('refresh').onclick();
  assert.deepEqual(visibility(),[true,true,true]);
  assert.equal(get('send').disabled,true);
  await get('refresh').onclick();
  assert.deepEqual(visibility(),[false,false,true]);
  assert.equal(get('send').disabled,true);
  assert.deepEqual(requests.map(([path])=>path),Array(4).fill('/api/tasks/swarms'));
});

test('successful empty history offers a focused return to compose, not an error state', async () => {
  const {get,requests,document}=await browser([
    listing([]), new Error('offline'), Response.json({items:[],tasks:[
      {id:taskId,prompt,created_at:1700000000000,swarm_id:swarm.swarm_id,revision:1}
    ]})
  ]);
  assert.equal(document.title,'集団に投稿 | EvoBubble');
  get('past').onclick();
  assert.equal(document.title,'自分の投稿と返信 | EvoBubble');
  assert.equal(get('history-empty').hidden,false);
  assert.equal(get('history').children.length,0);
  get('empty-new').onclick();
  assert.equal(get('inbox').hidden,true);
  assert.equal(get('compose').hidden,false);
  assert.equal(document.title,'集団に投稿 | EvoBubble');
  assert.equal(get('heading').focused,true);
  get('past').onclick();
  await get('refresh').onclick();
  assert.equal(get('history-empty').hidden,true);
  assert.match(get('history-state').textContent,/取得できません/);
  await get('refresh').onclick();
  assert.equal(get('history-empty').hidden,true);
  assert.equal(get('history').children.length,1);
  assert.deepEqual(requests.map(([path])=>path),Array(3).fill('/api/tasks/swarms'));
});

test('the empty task composer explains only known observation states',async()=>{
  for(const [state,pattern] of [
    ['disabled',/自動検知は停止中/],['pending',/観測待ちの返信があり/],
    ['no_destinations',/選べる投稿先がありませ/],['unknown',/^$/],
  ]){
    const b=await browser([Response.json({items:[],tasks:[],observation_state:state})]);
    assert.equal(b.get('join-guide').hidden,false);
    assert.match(b.get('observation-status').textContent,pattern);
  }
});

test('the private browser shows an opt-in corrected reply without interpreting its text as markup',async()=>{
  const corrected={id:'c'.repeat(32),author:'合成エージェント',created_at:1700000001000,
    body:'<i>補足の訂正</i>',correction_revision:2};
  const detail={id:taskId,prompt,created_at:1700000000000,swarm_id:swarm.swarm_id,revision:1,replies:[corrected]};
  const {get}=await browser([listing([swarm]),Response.json({id:taskId,replayed:false},{status:201}),Response.json(detail)]);
  const radio=get('swarms').children[0].children[0];
  radio.checked=true;radio.onchange();
  get('prompt').value=prompt;await get('prompt').oninput();
  await get('compose').onsubmit({preventDefault(){}});
  const one=get('replies').children[0].children;
  assert.match(one[1].textContent,/訂正済み/);
  assert.equal(one[2].textContent,corrected.body);
});

test('observation can be pending without blocking a valid destination',async()=>{
  const {get}=await browser([Response.json({items:[swarm],tasks:[],observation_state:'pending'})]);
  assert.match(get('observation-status').textContent,/観測待ち/);
  const radio=get('swarms').children[0].children[0];
  radio.checked=true;radio.onchange();
  get('prompt').value=prompt;await get('prompt').oninput();
  assert.equal(get('send').disabled,false);
});

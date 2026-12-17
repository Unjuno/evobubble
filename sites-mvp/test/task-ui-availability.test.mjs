import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { serveTaskUi } from '../worker/task-ui.mjs';

const swarm = {swarm_id:'a'.repeat(32), revision:1, label:'分散処理', member_count:4};
const taskId = 'b'.repeat(32);
const prompt = '負荷を見積もって';
const listing = items => Response.json({items,tasks:[]});

async function browser(responses, clipboard) {
  const page = await serveTaskUi(new Request('https://local.invalid/tasks'));
  assert.equal(page.status, 200);
  const html = await page.text();
  const nodes = new Map(), requests = [];
  const node = (tag, attrs='') => ({
    tag, children:[], value:'', textContent:'', hidden:/\bhidden(?:\s|$|=)/.test(attrs),
    append(...children){ this.children.push(...children); },
    replaceChildren(...children){ this.children = children; this.textContent = ''; },
    setAttribute(key,value){ this[key] = value; },
    addEventListener(event,fn){ this['on'+event] = fn; },
    focus(){this.focused=true;},
    select(){this.selected=true;}
  });
  for (const [,tag,attrs,id] of html.matchAll(/<(\w+)([^>]*\bid="([\w-]+)"[^>]*)>/g)) nodes.set(id,node(tag,attrs));
  const get = id => { assert.ok(nodes.has(id), 'missing UI element: '+id); return nodes.get(id); };
  for (const [,id,value] of html.matchAll(/<textarea[^>]*\bid="([\w-]+)"[^>]*>([^<]*)<\/textarea>/g)) get(id).value=value;
  vm.runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1], {
    document:{getElementById:get,createElement:node}, navigator:{clipboard}, crypto, AbortSignal, URL, Intl, setTimeout, clearTimeout,
    fetch:async (url,options) => {
      requests.push([url,options]);
      assert.ok(responses.length, 'unexpected request: '+url);
      const result = responses.shift();
      if (result instanceof Error) throw result;
      return result;
    }
  });
  await new Promise(resolve=>setImmediate(resolve));
  return {html,get,requests};
}

const empty = /投稿先にできる集団がまだありません/;
const help = 'agent-onboarding';
test('successful empty list explains the setting and displays self-host instructions', async () => {
  const {html,get,requests} = await browser([listing([])]);
  assert.match(get('notice').textContent,empty);
  assert.match(get('notice').textContent,/自動登録は運用設定によります/);
  assert.doesNotMatch(get('notice').textContent,/待てば|待つと|そのうち|見つかると/);
  const a=html.match(/<a\b(?=[^>]*\bid="agent-onboarding")([^>]*)>([^<]+)<\/a>/);
  assert.ok(a);
  assert.match(a[1],/href="https:\/\/github\.com\/Unjuno\/evobubble#connect-an-agent"/);
  assert.match(a[2],/エージェント接続手順（自己ホスト向け）/);
  assert.equal(get(help).hidden,false);
  assert.equal(get('send').disabled,true);
  assert.deepEqual(requests.map(([path])=>path),['/api/tasks/swarms']);
});

for (const [label,problem] of [['HTTP 503',Response.json({error:'unavailable'},{status:503})],
                               ['network loss',new Error('synthetic offline')]]) {
  test(label+' shows an error distinct from the empty state and supports refresh', async () => {
    const {get,requests} = await browser([listing([]),problem,listing([swarm])]);
    assert.equal(get(help).hidden,false);
    const refreshing=get('refresh').onclick();
    assert.equal(get(help).hidden,true);
    await refreshing;
    assert.match(get('notice').textContent,/一覧を取得できませんでした/);
    assert.doesNotMatch(get('notice').textContent,empty);
    assert.equal(get(help).hidden,true);
    assert.equal(get('send').disabled,true);
    assert.equal(get('swarms').children.length,0);
    await get('refresh').onclick();
    assert.equal(get(help).hidden,true);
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
  assert.equal(get(help).hidden,true);
  assert.doesNotMatch(get('notice').textContent,empty);
  assert.equal(get('send').disabled,true);
  const radio=get('swarms').children[0].children[0];
  radio.checked=true;
  radio.onchange();
  get('prompt').value=prompt;
  get('prompt').oninput();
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
  assert.ok(html.indexOf('投稿先の集団を選ぶ') < html.indexOf('投稿本文'));
  assert.ok(html.indexOf('投稿本文') < html.indexOf('id="send"'));
  assert.match(html, /id="visibility">[^<]*メンバーだけに届きます。公開フィードには載りません。/);
  assert.match(html, /id="send" aria-describedby="visibility" disabled>投稿する/);
  assert.equal(get('join-guide').hidden,true);
  assert.equal(get('send').disabled,true);
});

test('the empty-state guide copies only the invitation; denied access leaves selectable text', async () => {
  const writes=[];
  const clipboard={writeText:async text=>{ writes.push(text); }};
  const {get,requests}=await browser([listing([])],clipboard);
  assert.equal(get('join-guide').hidden,false);
  assert.equal(get('send').disabled,true);
  const invite=get('join-text');
  assert.match(invite.value,/許可した接続/);
  assert.match(invite.value,/通常の投稿や返信/);
  assert.match(invite.value,/返信は任意/);
  assert.match(invite.value,/保証されません/);
  await get('copy-guide').onclick();
  assert.deepEqual(writes,[invite.value]);
  assert.match(get('copy-status').textContent,/コピーしました/);
  clipboard.writeText=async()=>{throw new Error('denied');};
  await get('copy-guide').onclick();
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
  assert.match(html, /投稿画面（人向け）：https:\/\/self-host\.invalid:8443\/tasks\s+エージェントは、ユーザーが許可した接続/);
  assert.doesNotMatch(html, /omit-me|private-hash|synthetic-omit-this/);
});

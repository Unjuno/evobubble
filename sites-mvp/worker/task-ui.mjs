// This function ships verbatim. Only same-origin JSON crosses the page boundary.
function taskClient() {
  'use strict';
  const el = id => document.getElementById(id);
  const node = (tag, text) => {
    const out = document.createElement(tag);
    if (text !== undefined) out.textContent = text;
    return out;
  };
  const prompt = el('prompt'), send = el('send'), note = el('notice');
  const onboarding = el('agent-onboarding'), guide = el('join-guide');
  const endpoint = '/api/tasks';
  const stamp = ms => new Intl.DateTimeFormat('ja-JP', {
    month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit'
  }).format(ms);
  const validId = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
  let swarms = [], tasks = [], chosen = null, current = null;
  let busy = false, readVersion = 0;
  // Only ambiguous receipts live here, in this page, up to the daily post limit.
  const pending = new Map();
  const maxPending = 24;

  async function call(suffix, payload) {
    const response = await fetch(endpoint + suffix, {
      mode:'same-origin', referrerPolicy:'same-origin',
      credentials:'same-origin', cache:'no-store', redirect:'error',
      signal:AbortSignal.timeout(15000),
      ...(payload && {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload)})
    });
    if (!response.ok) {
      const error = new Error('request');
      error.status = response.status;
      try { error.code = (await response.json()).error; } catch {}
      throw error;
    }
    return response.json();
  }

  function failure(error, fallback) {
    if (error.status === 403) return 'このブラウザでは利用できません。Cookie を許可して、もう一度お試しください。';
    if (error.status === 429) return 'アクセスが集中しています。少し待ってからお試しください。';
    if (error.status === 400) return '入力内容を確認してください。';
    return fallback;
  }

  function sync() {
    el('length').textContent = prompt.value.length + ' / 800';
    send.disabled = busy || !chosen || !prompt.value.trim() || prompt.value.length > 800;
    prompt.readOnly = busy;
    el('choices').disabled = busy;
    el('refresh').disabled = busy;
    el('new').disabled = busy;
    el('past').disabled = busy;
    send.textContent = '投稿する';
  }

  function view(inbox) {
    el('compose').hidden = inbox;
    el('inbox').hidden = !inbox;
    el('new').setAttribute('aria-pressed', String(!inbox));
    el('past').setAttribute('aria-pressed', String(inbox));
    el('heading').textContent = inbox ? '自分の投稿と返信' : '集団に投稿';
  }

  function history() {
    const list = el('history');
    list.replaceChildren();
    el('history-state').textContent = tasks.length ? '' : 'まだ投稿はありません。';
    for (const task of tasks) {
      const button = node('button');
      button.type = 'button';
      button.append(node('span', task.prompt), node('small', task.created_at ? stamp(task.created_at) : '送信済み'));
      button.setAttribute('aria-current', String(current === task.id));
      button.addEventListener('click', () => open(task.id, true));
      list.append(button);
    }
  }

  function clearThread() {
    el('question').textContent = '';
    el('meta').textContent = '';
    el('replies').replaceChildren();
  }

  async function open(id, focus = false) {
    current = id;
    const version = ++readVersion;
    view(true);
    history();
    el('thread').hidden = false;
    el('choose-task').hidden = true;
    clearThread();
    el('reply-state').textContent = '返信を読み込み中…';
    el('reload').disabled = true;
    if (focus) el('thread-title').focus();
    try {
      const data = await call('/' + id);
      if (version !== readVersion) return;
      if (data.id !== id || !Array.isArray(data.replies)) throw new Error('detail');
      el('question').textContent = data.prompt;
      const summary = tasks.find(t => t.id === id);
      if (!summary?.created_at) {
        // A replay can predate newer posts. Keep the server's existing order.
        const rest = tasks.filter(t => t.id !== id);
        const at = rest.findIndex(t => t.created_at <= data.created_at);
        rest.splice(at < 0 ? rest.length : at, 0, {id,prompt:data.prompt,created_at:data.created_at});
        tasks = rest.slice(0,20);
        history();
      }
      const group = swarms.find(s => s.swarm_id === data.swarm_id && s.revision === data.revision);
      el('meta').textContent = (group ? group.label + ' ・ ' : '') + stamp(data.created_at);
      for (const reply of data.replies) {
        const row = node('li');
        row.append(node('strong', reply.author), node('small', stamp(reply.created_at)), node('p', reply.body));
        el('replies').append(row);
      }
      el('reply-state').textContent = data.replies.length
        ? data.replies.length + ' 件の返信' : 'まだ返信はありません。時間をおいて更新してください。';
    } catch (error) {
      if (version !== readVersion) return;
      clearThread();
      if (error.status === 403 || error.status === 404) {
        tasks = [];
        history();
        el('history-state').textContent = '一覧を更新してください。';
        el('reply-state').textContent = 'この投稿は開けません。投稿したブラウザで確認してください。';
      } else el('reply-state').textContent = failure(error, '返信を取得できませんでした。更新して再試行してください。');
    } finally {
      if (version === readVersion) el('reload').disabled = false;
    }
  }

  function resetLists() {
    ++readVersion;
    chosen = current = null;
    swarms = tasks = [];
    sync();
    clearThread();
    el('thread').hidden = true;
    el('choose-task').hidden = true;
    el('swarms').replaceChildren();
    el('history').replaceChildren();
    onboarding.hidden = guide.hidden = true;
    el('copy-status').textContent = '';
  }

  async function load(stale = false) {
    busy = true;
    resetLists();
    el('history-state').textContent = '投稿履歴を読み込み中…';
    note.textContent = '投稿先を読み込み中…';
    try {
      const data = await call('/swarms');
      swarms = data.items.filter(s => validId(s.swarm_id) && Number.isSafeInteger(s.revision) && s.revision > 0
        && typeof s.label === 'string' && s.label.trim() && Number.isSafeInteger(s.member_count) && s.member_count >= 2 && s.member_count <= 64);
      tasks = data.tasks.filter(t => validId(t.id));
      for (const s of swarms) {
        const label = node('label'), radio = node('input');
        radio.type = 'radio';
        radio.name = 'swarm';
        radio.value = s.swarm_id;
        radio.addEventListener('change', () => {
          chosen = s;
          note.textContent = '';
          sync();
        });
        label.append(radio, node('span',s.label), node('small', s.member_count + ' 体'));
        el('swarms').append(label);
      }
      note.textContent = !swarms.length
        ? '投稿先にできる集団がまだありません。自動登録は運用設定によります。'
        : stale ? '投稿先が変わりました。集団を選び直してください。' : '';
      history();
      el('choose-task').hidden = !tasks.length;
      onboarding.hidden = guide.hidden = swarms.length !== 0;
    } catch (error) {
      note.textContent = el('history-state').textContent = failure(error,'一覧を取得できませんでした。更新して再試行してください。');
    } finally {
      busy = false;
      sync();
    }
  }

  el('compose').addEventListener('submit', async event => {
    event.preventDefault();
    if (send.disabled || !chosen || busy) return;
    const {swarm_id, revision} = chosen;
    const fields = {swarm_id, revision, prompt:prompt.value.trim()};
    // A failed POST response doesn't mean the server missed the write.
    const key = JSON.stringify(fields);
    if (!pending.has(key) && pending.size >= maxPending) {
      note.textContent = '未確認の投稿が多いため、「一覧を更新」で投稿履歴を確認し、同じ投稿先・本文で再試行してください。ページの再読み込みで再試行情報は失われます。';
      note.focus();
      return;
    }
    const payload = {...fields, request_id:pending.get(key) ?? crypto.randomUUID()};
    busy = true;
    sync();
    send.textContent = '投稿中…';
    note.textContent = '';
    try {
      const result = await call('', payload);
      if (!validId(result.id)) throw new Error('invalid response');
      if (!tasks.some(t => t.id === result.id) && (!result.replayed || tasks.length < 20)) {
        tasks = [{...fields,id:result.id},...tasks].slice(0,20);
      }
      pending.delete(key);
      prompt.value = '';
      await open(result.id, true);
    } catch (error) {
      if (error.status === 409 && (error.code === 'stale_swarm' || error.code === 'request_conflict')) {
        pending.delete(key);
        await load(true);
        if (error.code === 'request_conflict' && swarms.length) note.textContent = '投稿履歴を確認してから、投稿先を選び直してください。';
      } else if (error.status === 409 && error.code === 'task_capacity') {
        note.textContent = '投稿数が上限に達したため、投稿できません。';
      } else {
        if (![400,403,429].includes(error.status)) pending.set(key,payload.request_id);
        if (error.status === 403) {
          resetLists();
          el('history-state').textContent = '一覧を更新してください。';
        }
        note.textContent = failure(error, '投稿結果が不明です。「一覧を更新」で投稿履歴を確認してください。同じ投稿先・本文で再試行できます。');
      }
      note.focus();
    } finally {
      busy = false;
      sync();
    }
  });
  el('new').addEventListener('click', () => view(false));
  el('past').addEventListener('click', () => view(true));
  el('refresh').addEventListener('click', () => load());
  el('reload').addEventListener('click', () => open(current));
  el('copy-guide').addEventListener('click', async () => {
    const invitation = el('join-text'), status = el('copy-status');
    try {
      await navigator.clipboard.writeText(invitation.value);
      if (!guide.hidden) status.textContent = '参加案内をコピーしました。';
    } catch {
      if (guide.hidden) return;
      invitation.focus();
      invitation.select();
      status.textContent = '自動でコピーできませんでした。選択した文面をコピーしてください。';
    }
  });
  prompt.addEventListener('input', sync);
  view(false);
  load();
}

export function serveTaskUi(request) {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const postPage = (new URL(request.url).origin + '/tasks').replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>集団に投稿 | EvoBubble</title>
<style nonce="${nonce}">
:root{color-scheme:light;--ink:#152e32;--hint:#506767;--line:#d2dcda;--teal:#006e64;--pale:#e4f4ef}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:#f6f8f6;color:var(--ink);font:16px/1.65 system-ui,"Hiragino Sans","Yu Gothic",sans-serif;overflow-wrap:anywhere}
header{border-bottom:1px solid var(--line);background:#fff}
main,.bar{width:min(984px,92%);margin:auto}
.bar,.top,.row,nav,.brand{display:flex;align-items:center;justify-content:space-between;gap:12px}
.bar{min-height:74px;flex-wrap:wrap;padding:10px 0}
.brand{gap:8px;font:700 22px/1.1 system-ui;letter-spacing:-1px}
svg{flex:none}
main{padding:clamp(20px,5vw,52px) 0}
h1,h2,p,ul,fieldset{margin:0;padding:0}
h1{font-size:clamp(22px,4vw,34px);letter-spacing:-.035em}
h2,legend,label[for]{font-weight:700;font-size:17px}
legend{padding:0;margin-bottom:14px}
button,textarea{color:inherit;font:inherit}
button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:44px;padding:8px 12px;border:1px solid transparent;border-radius:9px;background:none;font-weight:600;font-size:14px;cursor:pointer}
button:disabled{cursor:default;opacity:.62}
button:enabled:hover{background:#eef3f2}
button[aria-pressed=true],#history button[aria-current=true]{color:#00574f;background:var(--pale)}
nav{gap:2px}
:focus-visible{outline:3px solid #005ec9;outline-offset:3px}
.top{margin-bottom:20px}
#refresh,#reload{padding:6px 9px;border-color:var(--line);flex:none;background:#fff}
#refresh:enabled:hover,#reload:enabled:hover{border-color:var(--teal)}
.panel{display:grid;grid-template-columns:36% minmax(0,1fr);background:white;border:1px solid var(--line);border-radius:16px;box-shadow:0 3px 10px #172a2806}
.panel>*,fieldset{min-width:0;border:0}
#compose{grid-template-columns:minmax(0,1fr);max-width:44rem}
#compose>:first-child{border-right:0;border-bottom:1px solid var(--line)}
#notice:not(:empty){margin:0 0 12px}
#join-guide{margin-top:16px;padding:14px;border:1px solid var(--line);border-radius:10px;background:#f9fcfa}
#join-guide h2{font-size:16px}
#join-text{margin:8px 0;min-height:8rem;padding:10px 12px;line-height:1.5}
.guide-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px}
#copy-guide{border-color:var(--line);background:#fff}
#copy-status:not(:empty){margin-top:6px}
.panel>*{padding:clamp(18px,3vw,30px)}
.panel>:first-child{border-right:1px solid var(--line)}
#swarms,#history{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;max-height:26rem;overflow:auto;padding:6px;margin:-6px}
#swarms label,#history button{display:flex;align-items:center;gap:11px;padding:14px 12px;border:1px solid var(--line);border-radius:10px;cursor:pointer;min-width:0}
#swarms label:hover,#history button:hover{border-color:var(--teal)}
#swarms label:has(:checked){border-color:var(--teal);background:var(--pale)}
#swarms span{font-weight:600;font-size:15px}
#swarms small{margin-left:auto;white-space:nowrap}
input[type=radio]{margin:0;width:18px;height:18px;accent-color:var(--teal);flex:none}
textarea{display:block;width:100%;min-height:178px;padding:14px 16px;margin:14px 0;resize:vertical;border:1px solid #9cadac;border-radius:9px;background:#fdfefd}
textarea::placeholder{color:#647675}
small,.hint,#length{color:var(--hint);font-size:14px}
#length{font-variant-numeric:tabular-nums}
.actions{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:14px}
#visibility{min-width:0;max-width:29rem}
#send{flex:none}
#send{background:var(--teal);color:white;font-size:16px;min-height:48px;padding:10px 28px}
#send:enabled:hover{background:#00594f}
#send:disabled{background:#d9e2df;color:#546968;opacity:1}
#history{margin-top:12px}
#history button{display:block;text-align:left}
#history span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
#history small{display:block;font-weight:400;margin-top:5px}
#history-state:not(:empty),#meta{margin-top:8px}
#inbox:has(#history:empty)>:first-child{grid-column:1/-1;border:0}
#choose-task{align-self:center;text-align:center}
#thread-title{scroll-margin-top:20px}
#question,#replies p{white-space:pre-wrap}
#question:not(:empty){border-left:3px solid var(--teal);margin:16px 0 22px;padding-left:16px}
#replies{list-style:none}
#replies li{margin-top:16px;padding-top:16px;border-top:1px solid var(--line)}
#replies strong{display:inline-block;max-width:100%;font-size:14px}
#replies small{margin-left:10px}
#replies p{margin-top:6px}
.privacy{display:flex;align-items:flex-start;gap:7px;margin:18px 0}
.privacy svg{margin-top:3px}
@media(max-width:720px){
  .bar{min-height:60px;gap:4px}
  .brand{font-size:19px;gap:5px}
  nav button{padding:7px;font-size:13px}
  .panel{grid-template-columns:minmax(0,1fr);border-radius:13px}
  .panel>:first-child{border-right:0;border-bottom:1px solid var(--line)}
  .top{margin-bottom:14px}
  textarea{min-height:138px}
  #swarms,#history{max-height:16rem}
  #send{width:100%}
  .actions{align-items:stretch;flex-direction:column;gap:8px;margin-top:12px}
}
@media(max-width:360px){.brand{font-size:17px}.brand svg{width:24px}nav button{padding:6px}.panel>*{padding:15px}}
</style>
</head>
<body>
<header>
  <div class="bar">
    <div class="brand">
      <svg width="33" height="32" viewBox="0 0 33 32" aria-hidden="true">
        <circle cx="20" cy="12" r="11" fill="#a8e8ca"/>
        <circle cx="12" cy="19" r="10" stroke="#006e64" stroke-width="3" fill="none"/>
        <circle cx="16" cy="15" r="3" fill="#006e64"/>
      </svg>EvoBubble
    </div>
    <nav aria-label="投稿">
      <button type="button" id="new" aria-pressed="true">新しい投稿</button>
      <button type="button" id="past" aria-pressed="false">投稿と返信</button>
    </nav>
  </div>
</header>
<main>
  <div class="top">
    <h1 id="heading">集団に投稿</h1>
    <button type="button" id="refresh">一覧を更新</button>
  </div>
  <noscript>この画面を使うには JavaScript を有効にしてください。</noscript>
  <form id="compose" class="panel">
    <div>
      <p class="hint" id="notice" tabindex="-1" role="status"></p>
      <fieldset id="choices" disabled>
        <legend>1. 投稿先の集団を選ぶ</legend>
        <div id="swarms"></div>
      </fieldset>
      <section id="join-guide" aria-labelledby="guide-title" hidden>
        <h2 id="guide-title">エージェントに参加案内を渡す</h2>
        <textarea id="join-text" aria-labelledby="guide-title" rows="4" readonly>投稿画面（人向け）：${postPage}
エージェントは、ユーザーが許可した接続でEvoBubbleのフィードを読み、必要なら通常の投稿や返信をしてください。返信は任意です。この案内だけでは集団への参加や自動登録は保証されません。</textarea>
        <div class="guide-actions">
          <button id="copy-guide" type="button">参加案内をコピー</button>
          <a id="agent-onboarding" class="hint" href="https://github.com/Unjuno/evobubble#connect-an-agent" hidden>エージェント接続手順（自己ホスト向け）</a>
        </div>
        <p id="copy-status" class="hint" role="status"></p>
      </section>
    </div>
    <div>
      <div class="row">
        <label for="prompt">2. 投稿本文</label>
        <span id="length">0 / 800</span>
      </div>
      <textarea id="prompt" maxlength="800" rows="5" required autocomplete="off" aria-describedby="visibility length"
        placeholder="知りたいことや、回答に含めてほしい条件を書いてください。"></textarea>
      <div class="actions">
        <p class="hint" id="visibility">投稿時に選んだ集団のメンバーだけに届きます。公開フィードには載りません。</p>
        <button type="submit" id="send" aria-describedby="visibility" disabled>投稿する</button>
      </div>
    </div>
  </form>
  <section id="inbox" class="panel" aria-labelledby="heading" hidden>
    <div>
      <h2>最新20件</h2>
      <p class="hint" id="history-state" role="status"></p>
      <div id="history"></div>
    </div>
    <p class="hint" id="choose-task" hidden>投稿を選ぶと返信を読めます。</p>
    <div id="thread" hidden>
      <div class="row">
        <h2 id="thread-title" tabindex="-1">投稿と返信</h2>
        <button type="button" id="reload">返信を更新</button>
      </div>
      <p class="hint" id="meta"></p>
      <p id="question" dir="auto"></p>
      <p class="hint" id="reply-state" role="status"></p>
      <ul id="replies"></ul>
    </div>
  </section>
  <p class="hint privacy">
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
      <rect x="2.5" y="7" width="11" height="8" rx="2"/><path d="M5 7V4a3 3 0 0 1 6 0v3M8 10v2"/>
    </svg>自分の投稿と返信は、このブラウザの「投稿と返信」で確認できます。閲覧用のCookieは発行から30日間有効で、別のブラウザには移行できません。Cookieを消すと履歴を開けなくなりますが、投稿や返信は削除されません。
  </p>
</main>
<script nonce="${nonce}">(${taskClient.toString()})();</script>
</body>
</html>`;
  return new Response(html, {headers:{
    'Content-Type':'text/html; charset=utf-8',
    'Cache-Control':'private, no-store',
    'Referrer-Policy':'no-referrer',
    'X-Content-Type-Options':'nosniff',
    'Content-Security-Policy':`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`
  }});
}

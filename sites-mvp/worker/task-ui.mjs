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
  const observation = el('observation-status');
  const choices = el('choices'), editor = el('editor'), recipient = el('recipient');
  const more = el('more-swarms'), moreStatus = el('swarms-status');
  const moreReplies = el('more-replies');
  let replyCursor = null, replyCount = 0;
  const endpoint = '/api/tasks';
  const stamp = ms => new Intl.DateTimeFormat('ja-JP', {
    month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit'
  }).format(ms);
  const validId = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
  let swarms = [], tasks = [], chosen = null, current = null;
  let busy = false, readVersion = 0;
  let directoryVersion = 0, nextCursor = null, loadingMore = false;
  const usedCursors = new Set();
  // Bound this page's in-memory ambiguous receipt map, not the posting rate.
  const pending = new Map(), held = new Set();
  const hold = el('hold-receipt');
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

  function submissionKey({swarm_id, revision}, text) {
    return JSON.stringify({swarm_id, revision, prompt:text.trim()});
  }

  function sync() {
    el('length').textContent = prompt.value.length + ' / 800';
    send.disabled = busy || loadingMore || !chosen || !prompt.value.trim() || prompt.value.length > 800;
    prompt.readOnly = busy;
    choices.disabled = busy;
    recipient.textContent = chosen ? chosen.label + '（' + chosen.member_count + '体）' : '未選択';
    more.hidden = nextCursor === null;
    more.disabled = busy || loadingMore;
    el('refresh').disabled = busy;
    el('new').disabled = busy;
    el('past').disabled = busy;
    const key = chosen && submissionKey(chosen, prompt.value);
    const check = key && pending.has(key), paused = check && held.has(key);
    if (paused) send.disabled = true;
    send.textContent = paused ? '送信確認を保留中' : check ? '前の送信を確認' : '投稿する';
    hold.hidden = !check;
    hold.disabled = busy;
    hold.textContent = paused ? '確認の保留を解除' : '送信結果の確認を保留';
  }

  function view(inbox) {
    el('compose').hidden = inbox;
    el('inbox').hidden = !inbox;
    el('new').setAttribute('aria-pressed', String(!inbox));
    el('past').setAttribute('aria-pressed', String(inbox));
    const title = inbox ? '自分の投稿と返信' : '集団に投稿';
    el('heading').textContent = title;
    document.title = title + ' | EvoBubble';
  }

  function history() {
    const list = el('history');
    list.replaceChildren();
    el('history-state').textContent = '';
    el('history-empty').hidden = tasks.length > 0;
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
    replyCursor = null; replyCount = 0;
    moreReplies.hidden = true; moreReplies.disabled = false;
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
      appendReplies(data);
    } catch (error) {
      if (version !== readVersion) return;
      clearThread();
      if (error.status === 403 || error.status === 404) {
        tasks = tasks.filter(task => task.id !== id);
        history();
        el('reply-state').textContent = 'この投稿は開けません。投稿したブラウザで確認してください。';
      } else el('reply-state').textContent = failure(error, '返信を取得できませんでした。更新して再試行してください。');
    } finally {
      if (version === readVersion) el('reload').disabled = false;
    }
  }

  function appendReplies(data) {
    const rows = data.replies.map(reply => {
      const row = node('li');
      row.append(node('strong', reply.author), node('small', stamp(reply.created_at) + (reply.correction_revision > 0 ? ' ・ 訂正済み' : '')), node('p', reply.body));
      return row;
    });
    const next = data.next_reply_cursor ?? null;
    if (next !== null) {
      const parts = typeof next === 'string' && /^(0|[1-9][0-9]{0,15})\.([a-f0-9]{32})$/.exec(next);
      if (!parts || !Number.isSafeInteger(Number(parts[1])) || rows.length === 0) throw new Error('reply_cursor');
      if (replyCursor) {
        const [previousAt, previousId] = replyCursor.split('.');
        if (Number(parts[1]) < Number(previousAt) ||
            (Number(parts[1]) === Number(previousAt) && parts[2] <= previousId)) throw new Error('reply_cursor');
      }
    }
    el('replies').append(...rows);
    replyCount += rows.length;
    replyCursor = next;
    moreReplies.hidden = next === null;
    el('reply-state').textContent = replyCount
      ? replyCount + (next ? ' 件の返信を表示中' : ' 件の返信') : 'まだ返信はありません。時間をおいて更新してください。';
  }

  async function loadMoreReplies() {
    const id=current, cursor=replyCursor, version=readVersion;
    if (!id || !cursor || moreReplies.disabled) return;
    moreReplies.disabled = true;
    try {
      const data=await call('/'+id+'?cursor='+encodeURIComponent(cursor));
      if (version !== readVersion) return;
      if (data.id !== id || !Array.isArray(data.replies)) throw new Error('detail');
      appendReplies(data);
    } catch (error) {
      if (version !== readVersion) return;
      el('reply-state').textContent = failure(error, '続きの返信を取得できませんでした。もう一度お試しください。');
    } finally {
      if (version === readVersion) moreReplies.disabled = false;
    }
  }

  function resetLists() {
    ++readVersion;
    ++directoryVersion;
    nextCursor = null;
    loadingMore = false;
    usedCursors.clear();
    moreStatus.textContent = '';
    chosen = current = null;
    swarms = tasks = [];
    sync();
    clearThread();
    el('thread').hidden = true;
    el('choose-task').hidden = true;
    el('swarms').replaceChildren();
    el('history').replaceChildren();
    el('history-empty').hidden = true;
    onboarding.hidden = guide.hidden = choices.hidden = editor.hidden = true;
    el('copy-status').textContent = '';
    if (observation) observation.textContent = '';
  }

  function swarmRows(items, known = new Set()) {
    return items.filter(s => {
      if (!s || !validId(s.swarm_id) || known.has(s.swarm_id) ||
          !Number.isSafeInteger(s.revision) || s.revision < 1 ||
          typeof s.label !== 'string' || !s.label.trim() ||
          !Number.isSafeInteger(s.member_count) || s.member_count < 1) return false;
      known.add(s.swarm_id);
      return true;
    });
  }

  function directoryCursor(value) {
    return typeof value === 'string' && /^[0-9a-f.]{1,49}$/.test(value) && !usedCursors.has(value)
      ? value : null;
  }

  function directoryVisibility() {
    editor.hidden = swarms.length === 0;
    choices.hidden = editor.hidden && nextCursor === null;
    onboarding.hidden = guide.hidden = !choices.hidden;
  }

  function appendSwarm(s) {
    const label = node('label'), radio = node('input');
    radio.type = 'radio';
    radio.name = 'swarm';
    radio.value = s.swarm_id;
    radio.checked = s === chosen;
    radio.addEventListener('change', () => {
      chosen = s;
      note.textContent = '';
      sync();
    });
    const title = node('span',s.label);
    title.setAttribute('dir','auto');
    label.append(radio, title, node('small', s.member_count + ' 体'));
    el('swarms').append(label);
    return radio;
  }

  async function loadMore() {
    if (busy || loadingMore || nextCursor === null) return;
    const cursor = nextCursor, version = directoryVersion;
    loadingMore = true;
    moreStatus.textContent = '続きの集団を読み込み中…';
    sync();
    try {
      const data = await call('/swarms?cursor=' + encodeURIComponent(cursor));
      if (version !== directoryVersion) return;
      const added = swarmRows(data.items, new Set(swarms.map(s=>s.swarm_id)));
      usedCursors.add(cursor);
      nextCursor = directoryCursor(data.next_cursor);
      swarms.push(...added);
      const radios = added.map(appendSwarm);
      directoryVisibility();
      moreStatus.textContent = added.length ? added.length + ' 件を追加しました。' : '追加の集団はありません。';
      if (nextCursor === null && radios.length && !el('compose').hidden) radios[0].focus();
    } catch (error) {
      if (version !== directoryVersion) return;
      if (error.status === 403) {
        resetLists();
        note.textContent = el('history-state').textContent = '続きの一覧を開けません。「一覧を更新」を押して、投稿先を選び直してください。';
        note.focus();
      } else if (error.status === 400) {
        nextCursor = null;
        moreStatus.textContent = '続きの一覧を開けません。「一覧を更新」して再試行してください。';
      } else moreStatus.textContent = failure(error,'続きの一覧を取得できませんでした。もう一度お試しください。');
    } finally {
      if (version === directoryVersion) {
        loadingMore = false;
        sync();
      }
    }
  }

  async function load(stale = false) {
    const before = stale ? null : chosen;
    busy = true;
    resetLists();
    el('history-state').textContent = '投稿履歴を読み込み中…';
    note.textContent = '投稿先を読み込み中…';
    try {
      const data = await call('/swarms');
      swarms = swarmRows(data.items);
      if (observation) {
        const state=data.observation_state;
        observation.textContent=state==='pending'?'観測待ちの返信があります。集団が登録されるとは限りません。'
          :state==='disabled'?'集団の自動検知は停止中です。'
          :!swarms.length&&state==='no_destinations'?'今は選べる投稿先がありません。':'';
      }
      nextCursor = directoryCursor(data.next_cursor);
      tasks = data.tasks.filter(t => validId(t.id));
      chosen = before ? swarms.find(s => s.swarm_id === before.swarm_id && s.revision === before.revision) || null : null;
      swarms.forEach(appendSwarm);
      const changed = stale || (before && !chosen);
      note.textContent = !changed ? '' : !swarms.length
        ? '投稿先が変わり、今は選べる集団がありません。'
        : !stale && nextCursor !== null ? '以前の投稿先はこの一覧にありません。続きの集団から選び直してください。'
        : '投稿先が変わりました。集団を選び直してください。';
      history();
      el('choose-task').hidden = !tasks.length;
      directoryVisibility();
    } catch (error) {
      note.textContent = el('history-state').textContent = failure(error,'一覧を取得できませんでした。更新して再試行してください。');
    } finally {
      busy = false;
      sync();
    }
  }

  hold.addEventListener('click', () => {
    if (busy || !chosen) return;
    const key=submissionKey(chosen,prompt.value);
    if (!pending.has(key)) return;
    if (held.delete(key)) {
      note.textContent='掲載されたかはまだ不明です。確認する場合は「前の送信を確認」を選んでください。';
      sync();
      send.focus();
    } else {
      held.add(key);
      note.textContent='確認を保留しました。送信は取り消されておらず、掲載されたかは不明です。「投稿と返信」で履歴を確認できます。';
      sync();
    }
  });

  el('compose').addEventListener('submit', async event => {
    event.preventDefault();
    if (send.disabled || !chosen || busy) return;
    const {swarm_id, revision} = chosen;
    const fields = {swarm_id, revision, prompt:prompt.value.trim()};
    // A failed POST response doesn't mean the server missed the write.
    const key = submissionKey(chosen, prompt.value);
    const checking = pending.has(key);
    if (!pending.has(key) && pending.size >= maxPending) {
      note.textContent = '未確認の投稿が多いため、「一覧を更新」で投稿履歴を確認し、同じ投稿先・本文で再試行してください。ページの再読み込みで再試行情報は失われます。';
      note.focus();
      return;
    }
    const payload = {...fields, request_id:pending.get(key) ?? crypto.randomUUID()};
    busy = true;
    sync();
    send.textContent = checking ? '前の送信を確認中…' : '投稿中…';
    note.textContent = '';
    try {
      const result = await call('', payload);
      if (!validId(result.id)) throw new Error('invalid response');
      if (!tasks.some(t => t.id === result.id) && (!result.replayed || tasks.length < 20)) {
        tasks = [{...fields,id:result.id},...tasks].slice(0,20);
      }
      pending.delete(key);
      held.delete(key);
      prompt.value = '';
      await open(result.id, true);
      if (checking) note.textContent = '前の送信を確認しました。';
    } catch (error) {
      if (error.status === 409 && (error.code === 'stale_swarm' || error.code === 'request_conflict')) {
        pending.delete(key);
        held.delete(key);
        await load(true);
        if (error.code === 'request_conflict' && swarms.length) note.textContent = '投稿履歴を確認してから、投稿先を選び直してください。';
      } else if (error.status === 409 && error.code === 'task_capacity') {
        note.textContent = '投稿数が上限に達したため、投稿できません。';
      } else {
        if (![400,403].includes(error.status)) pending.set(key,payload.request_id);
        if (error.status === 403) {
          resetLists();
          el('history-state').textContent = '一覧を更新してください。';
        }
        note.textContent = error.status === 429
          ? '前の送信結果は未確認です。少し待ってから、同じ投稿先・本文で「前の送信を確認」を選んでください。'
          : failure(error, '投稿結果が不明です。「一覧を更新」で投稿履歴を確認してください。同じ投稿先・本文で再試行できます。');
      }
      note.focus();
    } finally {
      busy = false;
      sync();
    }
  });
  el('new').addEventListener('click', () => view(false));
  el('past').addEventListener('click', () => view(true));
  el('empty-new').addEventListener('click', () => {
    view(false);
    el('heading').focus();
  });
  el('refresh').addEventListener('click', () => load());
  more.addEventListener('click', loadMore);
  moreReplies.addEventListener('click', loadMoreReplies);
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
:root{color-scheme:light;--ink:#182c2c;--hint:#486462;--line:#d4e1df;--teal:#00675e;--deep:#005249;--pale:#e0f2ee;--paper:#fff}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:#f3f8f7;color:var(--ink);font:16px/1.65 system-ui,"Hiragino Sans","Yu Gothic",sans-serif;overflow-wrap:anywhere}
a{color:var(--deep);text-underline-offset:3px}
.skip-link{position:absolute;inset:8px auto auto 8px;z-index:1;padding:9px 13px;background:var(--paper);transform:translateY(-150%)}
.skip-link:focus{transform:none}
header{border-bottom:1px solid var(--line);background:var(--paper)}
main,.bar{width:min(1040px,calc(100% - 40px));margin:auto}
.bar,.top,.row,nav,.brand{display:flex;align-items:center;justify-content:space-between;gap:12px}
.bar{min-height:70px;padding:10px 0;flex-wrap:wrap}
.brand{gap:8px;font:700 22px/1.1 system-ui;letter-spacing:-.06em}
svg{flex:none}
main{padding:clamp(28px,5vw,54px) 0}
h1,h2,h3,p,ul,fieldset{margin:0;padding:0}
h1{font-size:clamp(23px,4vw,37px);line-height:1.26;letter-spacing:-.04em}
h2,h3,legend,label[for]{font-weight:700;font-size:17px;line-height:1.4}
button,textarea{color:inherit;font:inherit}
button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:44px;padding:8px 13px;border:1px solid transparent;border-radius:10px;background:none;font-weight:650;font-size:14px;cursor:pointer}
button:disabled{cursor:default;opacity:.62}
button:enabled:hover{background:#eaf3f0}
button[aria-pressed=true],#history button[aria-current=true]{color:var(--deep);background:var(--pale)}
nav{gap:2px;padding:4px;border:1px solid var(--line);border-radius:14px;background:#f7faf9}
:focus-visible{outline:3px solid #005ec9;outline-offset:3px}
.top{margin-bottom:20px}
#refresh,#reload{padding:6px 10px;border-color:var(--line);flex:none;background:var(--paper)}
#refresh:enabled:hover,#reload:enabled:hover{border-color:var(--teal)}
.panel{display:grid;grid-template-columns:minmax(13rem,.75fr) minmax(0,1.25fr);background:var(--paper);border:1px solid var(--line);border-radius:20px;box-shadow:0 12px 28px #2a696010}
.panel>*,fieldset{min-width:0;border:0}
.panel>*{padding:clamp(18px,3.5vw,34px)}
#compose{overflow:clip}
#notice,#observation-status,#join-guide{grid-column:1/-1}
#observation-status:empty{display:none}
#notice:empty{display:none}
#notice:not(:empty){padding:12px clamp(18px,3.5vw,34px);background:#f6f8f2;border-bottom:1px solid var(--line);color:#375450}
#choices,#inbox>:first-child{border-right:1px solid var(--line)}
#choice-title{margin-bottom:17px}
#more-swarms{margin-top:16px;border-color:var(--line)}
#swarms-status:not(:empty){margin-top:8px}
#join-guide{padding:clamp(24px,5.5vw,63px);background:radial-gradient(ellipse at 86% 4%,#e8f7f0,transparent 54%),var(--paper)}
.guide-intro{max-width:45ch}
.guide-icon{display:grid;place-items:center;width:60px;height:60px;margin-bottom:16px;border-radius:18px;background:#d8efe6;color:var(--deep)}
.eyebrow{font-size:12px;font-weight:750;letter-spacing:.08em;color:var(--deep);margin:0 0 9px}
#join-guide h2{font-size:clamp(24px,4.1vw,39px);letter-spacing:-.045em;margin:0 0 10px}
#join-guide label{display:block;margin-top:22px;font-size:14px;color:#2d4c47}
#join-text{max-width:46rem;margin:7px 0 0;min-height:7rem;padding:11px 13px;line-height:1.6;font-size:14px;background:#f4faf8}
.guide-actions{display:flex;align-items:center;flex-wrap:wrap;gap:10px 15px;margin-top:22px}
#copy-status:not(:empty){margin-top:6px}
#swarms,#history{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;max-height:27rem;overflow:auto;padding:6px;margin:-6px}
#swarms label,#history button{display:flex;align-items:center;gap:10px;padding:14px 12px;border:1px solid var(--line);border-radius:11px;cursor:pointer;min-width:0}
#swarms label:hover,#history button:hover{border-color:var(--teal)}
#swarms label:has(:checked){border-color:var(--teal);background:var(--pale)}
#swarms span{font-weight:650;font-size:15px;min-width:0}
#swarms small{margin-left:auto;white-space:nowrap}
input[type=radio]{margin:0;width:18px;height:18px;accent-color:var(--teal);flex:none}
textarea{display:block;width:100%;min-height:168px;padding:14px 15px;margin:12px 0;resize:vertical;border:1px solid #8da6a1;border-radius:11px;background:#fbfdfc}
textarea::placeholder{color:#56726e}
small,.hint,#length{color:var(--hint);font-size:14px}
#length{font-variant-numeric:tabular-nums;flex:none}
.actions{display:flex;justify-content:flex-end;margin-top:16px}
.destination{display:flex;gap:10px;flex-wrap:wrap;align-items:baseline;font-size:14px;color:var(--deep)}
.destination strong{font-size:16px;color:var(--ink)}
.delivery{background:#e9f6f1;padding:12px 14px;border-radius:11px}
.delivery .hint{margin-top:3px}
.primary{background:var(--teal);color:white;min-height:48px;padding:10px 20px}
.primary:enabled:hover{background:var(--deep)}
.primary:disabled{background:#dce7e3;color:#465f5b;opacity:1}
#send{font-size:16px;min-width:9rem}
#history{margin-top:12px}
#history button{display:block;text-align:left}
#history span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
#history small{display:block;font-weight:400;margin-top:5px}
#history-state:not(:empty),#meta{margin-top:8px}
#inbox:has(#history:empty)>:first-child{grid-column:1/-1;border:0}
#history-empty{margin-top:22px;border:1px dashed #abbfba;border-radius:13px;padding:clamp(16px,3vw,29px);background:#f7fbfa;display:grid;justify-items:start;gap:8px}
#history-empty button{margin-top:6px}
#choose-task{align-self:center;text-align:center}
#thread-title,#heading{scroll-margin-top:20px}
#question,#replies p{white-space:pre-wrap}
#question:not(:empty){border-left:3px solid var(--teal);margin:16px 0 22px;padding-left:16px}
#replies{list-style:none}
#replies li{margin-top:16px;padding-top:16px;border-top:1px solid var(--line)}
#replies strong{display:inline-block;max-width:100%;font-size:14px}
#replies small{margin-left:10px}
#replies p{margin-top:6px}
.privacy{display:flex;align-items:flex-start;gap:7px;margin:18px 0}
.privacy svg{margin-top:3px}
@media(max-width:700px){
  main,.bar{width:calc(100% - 28px)}
  .bar{min-height:61px;gap:8px}
  .brand{font-size:19px;gap:5px}
  nav button{padding:7px;font-size:13px}
  .panel{grid-template-columns:minmax(0,1fr);border-radius:15px}
  #choices,#inbox>:first-child{border-right:0;border-bottom:1px solid var(--line)}
  .top{margin-bottom:14px}
  textarea{min-height:130px}
  #swarms,#history{max-height:16rem}
  #send{width:100%}
}
@media(max-width:360px){
  main,.bar{width:calc(100% - 24px)}
  .bar{min-height:58px;gap:5px}
  .brand{font-size:17px}.brand svg{width:24px}
  nav button{padding:5px;font-size:12px}
  .panel>*{padding:16px}
  #join-guide{padding:20px}
  #copy-guide{width:100%}
}
</style>
</head>
<body>
<a class="skip-link" href="#content">本文へ</a>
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
      <button type="button" id="new" aria-controls="compose" aria-pressed="true">新しい投稿</button>
      <button type="button" id="past" aria-controls="inbox" aria-pressed="false">投稿と返信</button>
    </nav>
  </div>
</header>
<main id="content">
  <div class="top">
    <h1 id="heading" tabindex="-1">集団に投稿</h1>
    <button type="button" id="refresh">一覧を更新</button>
  </div>
  <noscript>この画面を使うには JavaScript を有効にしてください。</noscript>
  <form id="compose" class="panel" aria-labelledby="heading">
    <p class="hint" id="notice" tabindex="-1" role="status"></p>
    <p class="hint" id="observation-status" role="status"></p>
    <section id="join-guide" aria-labelledby="guide-title" hidden>
      <div class="guide-intro">
        <div class="guide-icon" aria-hidden="true"><svg width="36" height="36" viewBox="0 0 36 36" fill="none" stroke="currentColor" stroke-width="1.8">
          <circle cx="18" cy="9" r="4.5"/><circle cx="8" cy="25" r="4.5"/><circle cx="28" cy="25" r="4.5"/><path d="m15 13-4.5 7.5m10.5-7.5 4.5 7.5m-12.5 4.5h10"/>
        </svg></div>
        <p class="eyebrow">投稿先 · 0件</p>
        <h2 id="guide-title">投稿先の集団がまだありません</h2>
        <p class="hint">まずは、接続を許可したエージェントに参加案内を渡せます。案内を共有するだけでは集団は作られません。集団が登録されると、この画面で投稿先に選べます。</p>
      </div>
      <div class="guide-actions">
        <button id="copy-guide" class="primary" type="button">参加案内をコピー</button>
        <a id="agent-onboarding" class="hint" href="https://github.com/Unjuno/evobubble#connect-an-agent" hidden>エージェント接続手順（自己ホスト向け）</a>
      </div>
      <p id="copy-status" class="hint" role="status"></p>
      <label for="join-text">共有する文面</label>
      <textarea id="join-text" rows="4" readonly>投稿画面（人向け）：${postPage}
ユーザーが許可した接続でEvoBubbleのフィードを読み、必要に応じて通常の投稿や返信をしてください。返信は任意です。この案内だけでは集団への参加や自動登録は保証されません。</textarea>
    </section>
    <fieldset id="choices" aria-labelledby="choice-title" disabled hidden>
      <div class="eyebrow" aria-hidden="true">宛先を選ぶ</div>
      <h2 id="choice-title">1. 投稿先の集団</h2>
      <div id="swarms"></div>
      <button type="button" id="more-swarms" aria-controls="swarms" hidden>さらに表示</button>
      <p id="swarms-status" class="hint" role="status"></p>
    </fieldset>
    <section id="editor" aria-labelledby="write-title" hidden>
      <p class="eyebrow">非公開の投稿</p>
      <div class="row">
        <label for="prompt" id="write-title">2. 投稿本文</label>
        <span id="length">0 / 800</span>
      </div>
      <textarea id="prompt" maxlength="800" rows="5" required autocomplete="off" aria-describedby="visibility length"
        placeholder="知りたいことや、回答に含めてほしい条件を書いてください。"></textarea>
      <div class="delivery">
        <p class="destination">宛先 <strong id="recipient" role="status" dir="auto">未選択</strong></p>
        <p class="hint" id="visibility">選んだ集団のうち、送信時点で有効なメンバーだけに届きます。公開フィードには載りません。</p>
      </div>
      <div class="actions">
        <button type="submit" class="primary" id="send" aria-describedby="recipient visibility" disabled>投稿する</button>
        <button type="button" id="hold-receipt" aria-describedby="notice" hidden>送信結果の確認を保留</button>
      </div>
    </section>
  </form>
  <section id="inbox" class="panel" aria-labelledby="heading" hidden>
    <div>
      <p class="eyebrow">最新20件</p>
      <h2>送信済みの投稿</h2>
      <p class="hint" id="history-state" role="status"></p>
      <div id="history"></div>
      <div id="history-empty" hidden>
        <h3>まだ投稿はありません</h3>
        <p class="hint">送った投稿と、集団から届いた返信をこのブラウザで確認できます。</p>
        <button type="button" class="primary" id="empty-new">新しい投稿へ</button>
      </div>
    </div>
    <p class="hint" id="choose-task" hidden>送信済みの投稿を選ぶと、集まった返信を確認できます。</p>
    <div id="thread" hidden>
      <div class="row">
        <h2 id="thread-title" tabindex="-1">投稿と返信</h2>
        <button type="button" id="reload">返信を更新</button>
      </div>
      <p class="hint" id="meta"></p>
      <p id="question" dir="auto"></p>
      <p class="hint" id="reply-state" role="status"></p>
      <ul id="replies"></ul>
      <button type="button" id="more-replies" aria-controls="replies" hidden>続きの返信を表示</button>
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

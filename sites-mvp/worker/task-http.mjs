import { MVP_CAPACITY } from './capacity.mjs';

// A browser capability is independent of MCP tickets and never appears in JSON.
const COOKIE = '__Host-evobubble_tasks';
const DAY = 86_400_000, TTL = 30 * DAY, MAX_BYTES = 8192;
const AUTOMATIC_FRESH_MS = MVP_CAPACITY.swarmFreshMs;
const {directoryPage:DIRECTORY_PAGE}=MVP_CAPACITY;
// A response page is bounded, not the number of recipients or saved replies.
const REPLY_PAGE = 80;
const NOW = "(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const MINUTE = 'CAST(' + NOW + '/60000 AS INTEGER)';
const HEX_ID = /^[0-9a-f]{32}$/;
const RECEIPT_SCOPE = /^[0-9a-f]{64}$/;
const RECEIPT_KEY = /^[A-Za-z0-9_-]{8,64}$/;
const hex = bytes => [...bytes].map(x=>x.toString(16).padStart(2,'0')).join('');
const hash = async raw => hex(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(raw))));
// A domain-separated namespace, never an authorization credential or Cookie hash.
const receiptScope = raw => hash('EvoBubble browser receipt namespace v1\0'+raw);
const json = (status,value,extra={}) => new Response(JSON.stringify(value),{status,headers:{
  'content-type':'application/json; charset=utf-8','cache-control':'private, no-store',
  'x-content-type-options':'nosniff','cross-origin-resource-policy':'same-origin',...extra,
}});
const fail = (status,error,extra) => json(status,{error},extra);
const unavailable = () => fail(503,'temporarily_unavailable');
const missing = () => fail(404,'not_found');

function readCookie(request) {
  const matches = (request.headers.get('cookie') || '').split(';')
    .map(v=>v.trim()).filter(v=>v.startsWith(COOKIE+'='));
  const raw = matches.length===1 ? matches[0].slice(COOKIE.length+1) : '';
  return /^[0-9a-f]{64}$/.test(raw) ? raw : null;
}

async function readSubmission(request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
    return fail(415,'application_json_required');
  const length = request.headers.get('content-length');
  if (length!==null && (!/^\d+$/.test(length) || Number(length)>MAX_BYTES)) return fail(413,'body_too_large');
  if (!request.body) return fail(400,'invalid_json');
  const reader = request.body.getReader(), bytes = new Uint8Array(MAX_BYTES);
  let offset=0, value;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (offset + chunk.value.byteLength > MAX_BYTES) {
        void reader.cancel().catch(()=>{});
        return fail(413,'body_too_large');
      }
      bytes.set(chunk.value,offset);
      offset += chunk.value.byteLength;
    }
    value = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)));
  } catch { return fail(400,'invalid_json'); }
  finally { reader.releaseLock(); }
  const {swarm_id,revision,prompt,request_id} = value ?? {};
  if (typeof swarm_id!=='string' || !HEX_ID.test(swarm_id) ||
      !Number.isSafeInteger(revision) || revision<1 ||
      typeof request_id!=='string' || !RECEIPT_KEY.test(request_id) ||
      typeof prompt!=='string' || !prompt.length || prompt.length>800 || !prompt.trim() ||
      !prompt.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(prompt) ||
      Object.keys(value).length!==4) return fail(400,'invalid_arguments');
  return value;
}

// Every statement that accesses private data checks the authenticated browser hash and expiry.
const BROWSER = `WITH browser AS (
  SELECT browser_hash FROM evo_mvp_task_sessions
  WHERE browser_hash=? AND expires_at>${NOW}
) `;
function live(one=false) {
  // Keep the published revision; a new task pins only recipients eligible at insertion.
  return `, live AS (
    SELECT s.swarm_id,s.revision,s.label,s.updated_at,count(a.agent_id) AS member_count
    FROM evo_mvp_swarms s JOIN evo_mvp_swarm_members m
      ON m.swarm_id=s.swarm_id AND m.revision=s.revision
    LEFT JOIN evo_mvp_agents a ON a.agent_id=m.agent_id AND a.revoked_at IS NULL
      AND a.enrolled_at<=${NOW} AND a.expires_at>${NOW}
    WHERE s.active=1 AND (s.automatic=0 OR s.updated_at>${NOW}-${AUTOMATIC_FRESH_MS}) ${one ? 'AND s.swarm_id=? AND s.revision=?' : ''}
    GROUP BY s.swarm_id,s.revision,s.label,s.updated_at
    HAVING count(*)>=2 AND count(a.agent_id)>=1
  ) `;
}

function readCursor(url) {
  if (!url.search) return null;
  const value=url.searchParams.get('cursor');
  const parts=/^(0|[1-9][0-9]{0,15})\.([a-f0-9]{32})$/.exec(value??'');
  const time=Number(parts?.[1]);
  if(url.searchParams.size!==1||!parts||!Number.isSafeInteger(time))return false;
  return [time,parts[2]];
}

function directory(db,bind,cursor=null,{fresh=false}={}) {
  const page=db.prepare(BROWSER+live()+`SELECT swarm_id,revision,label,updated_at,member_count FROM live,browser
    ${cursor?'WHERE updated_at<? OR (updated_at=? AND swarm_id>?)':''}
    ORDER BY updated_at DESC,swarm_id LIMIT ?`).bind(...bind,...(cursor ? [cursor[0],...cursor] : []),DIRECTORY_PAGE+1);
  // Pagination looks up groups only. The first page still includes the caller's history.
  if(cursor||fresh)return [page];
  return [page,historyPage(db,bind,null)];
}

function historyPage(db,bind,cursor) {
  return db.prepare(BROWSER+`SELECT t.id,t.prompt,t.created_at,t.swarm_id,t.revision
    FROM evo_mvp_tasks t JOIN browser b ON b.browser_hash=t.browser_hash
    ${cursor===null?'':'WHERE t.seq<(SELECT boundary.seq FROM evo_mvp_tasks boundary WHERE boundary.id=? AND boundary.browser_hash=b.browser_hash)'} ORDER BY t.seq DESC LIMIT 21`)
    .bind(...bind,...(cursor===null?[]:[cursor]));
}

function historyResult(rows) {
  const tasks=rows.slice(0,20);
  return rows.length>20?{tasks,next_history_cursor:rows[19].id}:{tasks};
}

function directoryResult(groups,tasks=[]) {
  const page=groups.slice(0,DIRECTORY_PAGE);
  const items=page.map(({swarm_id,revision,label,member_count})=>({swarm_id,revision,label,member_count}));
  if(groups.length<=DIRECTORY_PAGE)return {items,...historyResult(tasks)};
  const last=page.at(-1);
  return {items,...historyResult(tasks),next_cursor:last.updated_at+'.'+last.swarm_id};
}

async function optionalDetailRead(work) {
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(work),
      new Promise(resolve=>{timer=setTimeout(resolve,120);})]);
  } catch { return undefined; }
  finally { clearTimeout(timer); }
}

async function emptyDirectoryObservation(db,enabled) {
  if (!enabled) return 'disabled';
  return optionalDetailRead(async()=>{
    const [result]=await db.batch([db.prepare(`
      SELECT coalesce((SELECT max(seq) FROM evo_mvp_replies),0)>
        coalesce((SELECT consumed_seq FROM evo_mvp_swarm_ticks WHERE singleton=1),0) AS pending`).bind()]);
    const pending=result?.success ? result.results?.[0]?.pending : undefined;
    return pending===1 ? 'pending' : pending===0 ? 'no_destinations' : undefined;
  });
}

function detail(db,bind,id,cursor,corrections) {
  const owned = BROWSER+`, owned AS (
    SELECT t.id,t.prompt,t.created_at,t.swarm_id,t.revision
    FROM evo_mvp_tasks t JOIN browser b ON b.browser_hash=t.browser_hash WHERE t.id=?
  ) `;
  return [
    db.prepare(owned+'SELECT * FROM owned').bind(...bind,id),
    db.prepare(owned+`SELECT r.id,a.research_author AS author,${corrections ? 'COALESCE(c.body,r.body) AS body,r.created_at,COALESCE(c.revision,0) AS correction_revision' : 'r.body,r.created_at'}
      FROM owned t JOIN evo_mvp_task_replies r ON r.task_id=t.id
      JOIN evo_mvp_agents a ON a.agent_id=r.agent_id
      ${corrections ? 'LEFT JOIN evo_mvp_task_reply_corrections c ON c.reply_id=r.id AND c.revision=(SELECT MAX(x.revision) FROM evo_mvp_task_reply_corrections x WHERE x.reply_id=r.id)' : ''}
      ${cursor?'WHERE (r.created_at,r.id)>(?,?)':''}
      ORDER BY r.created_at,r.id LIMIT ?`).bind(...bind,id,...(cursor??[]),REPLY_PAGE+1),
  ];
}

// Optional, same-database pilot. Unknown or stale measurements never prove
// capacity refusal. A previously saved receipt uses a read-only fast path.
async function taskCapacityPilot(db,env,bind,submission) {
  if (env.EVO_CAPACITY_TASK_GUARD!=='1'||!/^\d{4,15}$/.test(env.EVO_VERIFIED_DB_QUOTA_BYTES??'')) return null;
  const quota=Number(env.EVO_VERIFIED_DB_QUOTA_BYTES);
  if (quota<1000) return null;
  const {swarm_id,revision,request_id}=submission;
  try {
    const started=Date.now();
    const [measurement]=await db.batch([db.prepare(BROWSER+
      'SELECT p.generation,p.paused,p.cleanup_exhausted,t.id,t.swarm_id,t.revision,t.prompt FROM browser b '+
      'LEFT JOIN evo_mvp_capacity_pilot p ON p.singleton=1 '+
      'LEFT JOIN evo_mvp_tasks t ON t.browser_hash=b.browser_hash AND t.request_id=?')
      .bind(...bind,request_id)]);
    const measuredAt=Date.now(), row=measurement?.results?.[0], size=measurement?.meta?.size_after;
    if (measurement?.success!==true||!row) return null;
    if (row.id) return {prior:row};
    if (!Number.isSafeInteger(row.generation)||row.generation<0||
        !Number.isSafeInteger(size)||size<0||measurement.meta.served_by_primary===false||
        measuredAt<started||measuredAt-started>5000) return null;
    const free=quota-size;
    const pause=free>=Math.ceil(quota/5)?0:row.paused===1||
      (free<=Math.floor(quota/20)&&row.cleanup_exhausted===1)?1:0;
    const fresh=' BETWEEN '+NOW+'-5000 AND '+NOW+'+5000';
    return {
      update:db.prepare(BROWSER+live(true)+
        'UPDATE evo_mvp_capacity_pilot SET generation=generation+1,paused=?,measured_at=? '+
        'WHERE singleton=1 AND generation=? AND ?'+fresh+
        ' AND EXISTS (SELECT 1 FROM browser,live) AND NOT EXISTS (SELECT 1 FROM evo_mvp_tasks t '+
        'JOIN browser b ON b.browser_hash=t.browser_hash WHERE t.request_id=?)')
        .bind(...bind,swarm_id,revision,pause,measuredAt,row.generation,measuredAt,request_id),
      predicate:'EXISTS (SELECT 1 FROM evo_mvp_capacity_pilot WHERE singleton=1 AND paused=1 AND measured_at'+fresh+')',
    };
  } catch { return null; }
}

function create(db,bind,{swarm_id,revision,prompt,request_id},capacity) {
  const id = crypto.randomUUID().replaceAll('-','');
  const gate = BROWSER+live(true);
  const args = [...bind,swarm_id,revision], blocked=capacity?.predicate;
  return [
    db.prepare(gate+`INSERT INTO evo_mvp_tasks(id,browser_hash,swarm_id,revision,prompt,request_id,created_at)
      SELECT ?,b.browser_hash,s.swarm_id,s.revision,?,?,${NOW} FROM browser b,live s
      WHERE NOT EXISTS (SELECT 1 FROM evo_mvp_tasks t WHERE t.browser_hash=b.browser_hash AND t.request_id=?)
      ${blocked ? 'AND NOT '+blocked : ''} RETURNING id`)
      .bind(...args,id,prompt,request_id,request_id),
    // Pin only a freshly inserted task. A replay's newly generated ID cannot select its old row.
    db.prepare(`INSERT INTO evo_mvp_task_recipients(task_id,agent_id)
      SELECT t.id,m.agent_id FROM evo_mvp_tasks t JOIN evo_mvp_swarm_members m
        ON m.swarm_id=t.swarm_id AND m.revision=t.revision
      JOIN evo_mvp_agents a ON a.agent_id=m.agent_id AND a.revoked_at IS NULL
        AND a.enrolled_at<=t.created_at AND a.expires_at>t.created_at
      WHERE t.id=? AND t.browser_hash=? AND EXISTS (
        SELECT 1 FROM evo_mvp_task_sessions WHERE browser_hash=t.browser_hash AND expires_at>t.created_at
      )`).bind(id,...bind),
    db.prepare(gate+`SELECT t.id,t.swarm_id,t.revision,t.prompt,
      CASE WHEN t.id IS NOT NULL THEN NULL WHEN NOT EXISTS (SELECT 1 FROM live) THEN 'stale_swarm'
        ${blocked ? 'WHEN '+blocked+" THEN 'capacity_not_accepted'" : ''}
        ELSE 'temporarily_unavailable' END AS refusal
      FROM browser b LEFT JOIN evo_mvp_tasks t ON t.browser_hash=b.browser_hash AND t.request_id=?`)
      .bind(...args,request_id),
  ];
}

function savedReceipt(submission,saved,replayed) {
  if (!HEX_ID.test(saved.id??'')) return unavailable();
  if (saved.swarm_id!==submission.swarm_id || saved.revision!==submission.revision ||
      saved.prompt!==submission.prompt) return fail(409,'request_conflict');
  return json(replayed?200:201,{id:saved.id,replayed});
}

function receipt(submission,results) {
  const saved = results[2].results[0];
  if (!saved) return unavailable();
  if (saved.refusal==='stale_swarm') return fail(409,'stale_swarm');
  if (saved.refusal==='capacity_not_accepted'&&results[0].results.length===0&&results[1].meta?.changes===0)
    return json(503,{error:'capacity_not_accepted',accepted:false});
  if (saved.refusal) return unavailable();
  return savedReceipt(submission,saved,results[0].results.length===0);
}

async function openBrowser(db,enabled,scopeWanted) {
  const raw = hex(crypto.getRandomValues(new Uint8Array(32)));
  const bind = [await hash(raw)];
  const batch = await db.batch([
    db.prepare(`DELETE FROM evo_mvp_task_sessions WHERE browser_hash IN (
      SELECT browser_hash FROM evo_mvp_task_sessions WHERE expires_at<=${NOW} ORDER BY expires_at LIMIT 128
    )`).bind(),
    db.prepare(`INSERT INTO evo_mvp_task_sessions(browser_hash,expires_at,minute,used,permit)
      VALUES (?,${NOW}+?,${MINUTE},1,'')`).bind(bind[0],TTL),
    ...directory(db,bind,null,{fresh:true}),
  ]);
  if (!batch.every(r=>r.success)) return unavailable();
  const result=directoryResult(batch[2].results);
  if (scopeWanted) result.receipt_scope=await receiptScope(raw);
  if (!enabled) result.observation_state='disabled';
  return json(200,result,{
    'set-cookie':`${COOKIE}=${raw}; Secure; HttpOnly; Path=/; SameSite=Strict; Max-Age=${TTL/1000}`,
  });
}

export async function serveTaskHttp(request,env) {
  const url = new URL(request.url), path = url.pathname;
  const list = path==='/api/tasks/swarms', post = path==='/api/tasks';
  const history=path==='/api/tasks/history';
  const lookup = path==='/api/tasks/receipts';
  const id = /^\/api\/tasks\/([0-9a-f]{32})$/.exec(path)?.[1];
  if (!list && !post && !id && !lookup && !history) return missing();
  if (url.protocol!=='https:' || (url.search && !list && !id && !history)) return fail(400,'https_without_query_required');
  const method = post ? 'POST' : 'GET';
  if (request.method!==method) return fail(405,'method_not_allowed',{allow:method});
  const origin = request.headers.get('origin'), site = request.headers.get('sec-fetch-site');
  if (((post || origin!==null) && origin!==url.origin) || (site!==null && site!=='same-origin'))
    return fail(403,'origin_not_allowed');
  const cursor = list || id ? readCursor(url) : null;
  if (cursor===false) return fail(400,'invalid_cursor');
  const h=url.searchParams.get('cursor');
  const hc=history&&url.search ? h : null;
  if(history&&url.search&&(url.searchParams.size!==1||!HEX_ID.test(h??''))) return fail(400,'invalid_cursor');
  const scopeWanted=list&&!cursor&&request.headers.get('x-evobubble-receipt')==='1';
  const scopeHeader=(post||lookup)?request.headers.get('x-evobubble-receipt-scope'):null;
  const lookupKey=lookup?request.headers.get('x-evobubble-receipt-key'):null;
  if ((lookup && (scopeHeader===null||!RECEIPT_KEY.test(lookupKey??''))) ||
      (scopeHeader!==null&&!RECEIPT_SCOPE.test(scopeHeader))) return fail(400,'invalid_receipt');
  const db = env.DB;
  if (!db) return unavailable();
  try {
    const raw = readCookie(request);
    const denied = () => list && !cursor ? openBrowser(db,env.EVO_AGENT_MVP_SWARMS_ENABLED==='1',scopeWanted) : id ? missing() : fail(403,'browser_required');
    if (!raw) return await denied();
    const scope=scopeWanted||scopeHeader!==null ? await receiptScope(raw) : null;
    // Check the exact Cookie present on this request, not a value captured by
    // the UI before another tab changed the Cookie. Legacy clients may omit the header.
    if (scopeHeader!==null && scopeHeader!==scope) return fail(409,'receipt_scope_changed');
    const submission = post ? await readSubmission(request) : null;
    if (submission instanceof Response) return submission;
    const bind = [await hash(raw)];
    const capacity = post ? await taskCapacityPilot(db,env,bind,submission) : null;
    if (capacity?.prior) return savedReceipt(submission,capacity.prior,true);
    const active = db.prepare(`SELECT 1 AS active FROM evo_mvp_task_sessions
      WHERE browser_hash=? AND expires_at>${NOW}`).bind(bind[0]);
    const work = list ? directory(db,bind,cursor) : id ? detail(db,bind,id,cursor,false) : history ? [historyPage(db,bind,hc)] : lookup ? [
      db.prepare(BROWSER+`SELECT t.id FROM browser b JOIN evo_mvp_tasks t ON t.browser_hash=b.browser_hash
        WHERE t.request_id=?`).bind(...bind,lookupKey),
    ] : create(db,bind,submission,capacity);
    const batch = await db.batch([active,...(capacity ? [capacity.update] : []),...work]);
    if (!batch.every(r=>r.success)) return unavailable();
    const [state] = batch;
    const results = batch.slice(capacity?2:1);
    if (!state.results.length) return await denied();
    if (post) return receipt(submission,results);
    const first = results[0].results, second = results[1]?.results??[];
    if (history) return json(200,historyResult(first));
    if (lookup) return first.length ? json(200,{id:first[0].id}) : missing();
    if (list) {
      const directory=directoryResult(first,second);
      if (!cursor) {
        if (scopeWanted) directory.receipt_scope=scope;
        const state=await emptyDirectoryObservation(db,env.EVO_AGENT_MVP_SWARMS_ENABLED==='1');
        if (state&&(!directory.items.length||state==='pending'||state==='disabled')) directory.observation_state=state;
      }
      return json(200,directory);
    }
    if (!first.length) return missing();
    let replies=second;
    if (second.length && env.EVO_TASK_CORRECTIONS_ENABLED==='1') {
      // Only the owner of an existing thread can get the optional view.
      // Missing schema, a changed permit, latency, or a concurrent new reply
      // must not replace the already-authorized, stable original view.
      const overlay=await optionalDetailRead(async()=>{
        const [result]=await db.batch([detail(db,bind,id,cursor,true)[1]]);
        return result?.success && Array.isArray(result.results) ? result.results : undefined;
      });
      if (overlay?.length===second.length && overlay.every((row,i)=>row.id===second[i].id)) replies=overlay;
    }
    const page=replies.slice(0,REPLY_PAGE);
    const result={...first[0],replies:page};
    if(replies.length>REPLY_PAGE){
      const last=page.at(-1);
      result.next_reply_cursor=last.created_at+'.'+last.id;
    }
    return json(200,result);
  } catch { return unavailable(); }
}


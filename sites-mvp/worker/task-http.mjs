import { MVP_CAPACITY } from './capacity.mjs';

// A browser capability is independent of MCP tickets and never appears in JSON.
const COOKIE = '__Host-evobubble_tasks';
const DAY = 86_400_000, TTL = 30 * DAY, MAX_BYTES = 8192;
const AUTOMATIC_FRESH_MS = MVP_CAPACITY.swarmFreshMs;
const {browserSessions:MAX_SESSIONS,browserIssuancePerRollingMinute:ISSUES_PER_MIN,
  browserCallsPerCalendarMinute:CALLS_PER_MIN,directoryPage:DIRECTORY_PAGE,swarmMembers:MAX_SWARM_MEMBERS}=MVP_CAPACITY;
const NOW = "(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const MINUTE = 'CAST(' + NOW + '/60000 AS INTEGER)';
const HEX_ID = /^[0-9a-f]{32}$/;
const hex = bytes => [...bytes].map(x=>x.toString(16).padStart(2,'0')).join('');
const hash = async raw => hex(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(raw))));
const json = (status,value,extra={}) => new Response(JSON.stringify(value),{status,headers:{
  'content-type':'application/json; charset=utf-8','cache-control':'private, no-store',
  'x-content-type-options':'nosniff','cross-origin-resource-policy':'same-origin',...extra,
}});
const fail = (status,error,extra) => json(status,{error},extra);
const unavailable = () => fail(503,'temporarily_unavailable');
const missing = () => fail(404,'not_found');
const busy = () => fail(429,'rate_limit',{'retry-after':'60'});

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
      typeof request_id!=='string' || !/^[A-Za-z0-9_-]{8,64}$/.test(request_id) ||
      typeof prompt!=='string' || !prompt.length || prompt.length>800 || prompt.trim()!==prompt ||
      !prompt.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(prompt) ||
      Object.keys(value).length!==4) return fail(400,'invalid_arguments');
  return value;
}

// Each statement in a batch is gated by the same one-use permit and browser hash.
const BROWSER = `WITH browser AS (
  SELECT browser_hash FROM evo_mvp_task_sessions
  WHERE browser_hash=? AND permit=? AND expires_at>${NOW}
) `;
function live(one=false) {
  // A partly expired detection is stale, not a new, smaller set of addressees.
  return `, live AS (
    SELECT s.swarm_id,s.revision,s.label,s.updated_at,count(*) AS member_count
    FROM evo_mvp_swarms s JOIN evo_mvp_swarm_members m
      ON m.swarm_id=s.swarm_id AND m.revision=s.revision
    LEFT JOIN evo_mvp_agents a ON a.agent_id=m.agent_id AND a.revoked_at IS NULL AND a.expires_at>${NOW}
    WHERE s.active=1 AND (s.automatic=0 OR s.updated_at>${NOW}-${AUTOMATIC_FRESH_MS}) ${one ? 'AND s.swarm_id=? AND s.revision=?' : ''}
    GROUP BY s.swarm_id,s.revision,s.label,s.updated_at
    HAVING count(*) BETWEEN 2 AND ${MAX_SWARM_MEMBERS} AND count(a.agent_id)=count(*)
  ) `;
}

function readDirectoryCursor(url) {
  if (!url.search) return null;
  const value=url.searchParams.get('cursor');
  const parts=/^(0|[1-9][0-9]{0,15})\.([a-f0-9]{32})$/.exec(value??'');
  const time=Number(parts?.[1]);
  if(url.searchParams.size!==1||!parts||!Number.isSafeInteger(time))return false;
  return [time,time,parts[2]];
}

function directory(db,bind,cursor=null) {
  const page=db.prepare(BROWSER+live()+`SELECT swarm_id,revision,label,updated_at,member_count FROM live,browser
    ${cursor?'WHERE updated_at<? OR (updated_at=? AND swarm_id>?)':''}
    ORDER BY updated_at DESC,swarm_id LIMIT ?`).bind(...bind,...(cursor??[]),DIRECTORY_PAGE+1);
  // Pagination looks up groups only. The first page still includes the caller's history.
  if(cursor)return [page];
  return [page,db.prepare(BROWSER+`SELECT t.id,t.prompt,t.created_at,t.swarm_id,t.revision
    FROM evo_mvp_tasks t JOIN browser b ON b.browser_hash=t.browser_hash
    ORDER BY t.seq DESC LIMIT 20`).bind(...bind)];
}

function directoryResult(groups,tasks=[]) {
  const page=groups.slice(0,DIRECTORY_PAGE);
  const items=page.map(({swarm_id,revision,label,member_count})=>({swarm_id,revision,label,member_count}));
  if(groups.length<=DIRECTORY_PAGE)return {items,tasks};
  const last=page.at(-1);
  return {items,tasks,next_cursor:last.updated_at+'.'+last.swarm_id};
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

function detail(db,bind,id,corrections) {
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
      ORDER BY r.created_at,r.id LIMIT ${MAX_SWARM_MEMBERS}`).bind(...bind,id),
  ];
}

function create(db,bind,{swarm_id,revision,prompt,request_id}) {
  const id = crypto.randomUUID().replaceAll('-','');
  const gate = BROWSER+live(true);
  const args = [...bind,swarm_id,revision];
  return [
    db.prepare(gate+`INSERT INTO evo_mvp_tasks(id,browser_hash,swarm_id,revision,prompt,request_id,created_at)
      SELECT ?,b.browser_hash,s.swarm_id,s.revision,?,?,${NOW} FROM browser b,live s
      WHERE NOT EXISTS (SELECT 1 FROM evo_mvp_tasks t WHERE t.browser_hash=b.browser_hash AND t.request_id=?)
      RETURNING id`)
      .bind(...args,id,prompt,request_id,request_id),
    // Pin only a freshly inserted task. A replay's newly generated ID cannot select its old row.
    db.prepare(`INSERT INTO evo_mvp_task_recipients(task_id,agent_id)
      SELECT t.id,m.agent_id FROM evo_mvp_tasks t JOIN evo_mvp_swarm_members m
        ON m.swarm_id=t.swarm_id AND m.revision=t.revision
      WHERE t.id=? AND t.browser_hash=? AND EXISTS (
        SELECT 1 FROM evo_mvp_task_sessions WHERE browser_hash=t.browser_hash AND permit=?
      )`).bind(id,...bind),
    db.prepare(gate+`SELECT t.id,t.swarm_id,t.revision,t.prompt,
      CASE WHEN t.id IS NOT NULL THEN NULL WHEN NOT EXISTS (SELECT 1 FROM live) THEN 'stale_swarm'
        ELSE 'temporarily_unavailable' END AS refusal
      FROM browser b LEFT JOIN evo_mvp_tasks t ON t.browser_hash=b.browser_hash AND t.request_id=?`)
      .bind(...args,request_id),
  ];
}

function receipt(submission,results) {
  const saved = results[2].results[0];
  if (!saved) return unavailable();
  if (saved.refusal) return saved.refusal==='stale_swarm' ? fail(409,'stale_swarm') : unavailable();
  if (saved.swarm_id!==submission.swarm_id || saved.revision!==submission.revision ||
      saved.prompt!==submission.prompt) return fail(409,'request_conflict');
  const replayed = results[0].results.length===0;
  return json(replayed?200:201,{id:saved.id,replayed});
}

async function openBrowser(db) {
  const raw = hex(crypto.getRandomValues(new Uint8Array(32)));
  const bind = [await hash(raw),crypto.randomUUID()];
  const batch = await db.batch([
    db.prepare(`DELETE FROM evo_mvp_task_sessions WHERE browser_hash IN (
      SELECT browser_hash FROM evo_mvp_task_sessions WHERE expires_at<=${NOW} ORDER BY expires_at LIMIT 128
    )`).bind(),
    db.prepare(`INSERT INTO evo_mvp_task_sessions(browser_hash,expires_at,minute,used,permit)
      SELECT ?,${NOW}+?,${MINUTE},1,? WHERE (SELECT count(*) FROM evo_mvp_task_sessions)<?
        AND (SELECT count(*) FROM evo_mvp_task_sessions WHERE expires_at>${NOW}+?-60000)<?
      RETURNING 1 AS issued`).bind(bind[0],TTL,bind[1],MAX_SESSIONS,TTL,ISSUES_PER_MIN),
    ...directory(db,bind),
  ]);
  if (!batch.every(r=>r.success)) return unavailable();
  if (!batch[1].results.length) return busy();
  return json(200,directoryResult(batch[2].results,batch[3].results),{
    'set-cookie':`${COOKIE}=${raw}; Secure; HttpOnly; Path=/; SameSite=Strict; Max-Age=${TTL/1000}`,
  });
}

export async function serveTaskHttp(request,env) {
  const url = new URL(request.url), path = url.pathname;
  const list = path==='/api/tasks/swarms', post = path==='/api/tasks';
  const id = /^\/api\/tasks\/([0-9a-f]{32})$/.exec(path)?.[1];
  if (!list && !post && !id) return missing();
  if (url.protocol!=='https:' || (url.search && !list)) return fail(400,'https_without_query_required');
  const method = post ? 'POST' : 'GET';
  if (request.method!==method) return fail(405,'method_not_allowed',{allow:method});
  const origin = request.headers.get('origin'), site = request.headers.get('sec-fetch-site');
  if (((post || origin!==null) && origin!==url.origin) || (site!==null && site!=='same-origin'))
    return fail(403,'origin_not_allowed');
  const cursor = list ? readDirectoryCursor(url) : null;
  if (cursor===false) return fail(400,'invalid_cursor');
  const db = env.DB;
  if (!db) return unavailable();
  try {
    const raw = readCookie(request);
    const denied = () => list && !cursor ? openBrowser(db) : id ? missing() : fail(403,'browser_required');
    if (!raw) return await denied();
    const submission = post ? await readSubmission(request) : null;
    if (submission instanceof Response) return submission;
    const bind = [await hash(raw),crypto.randomUUID()];
    const charge = db.prepare(`UPDATE evo_mvp_task_sessions SET minute=${MINUTE},
      used=CASE WHEN minute<${MINUTE} THEN 1 ELSE used+1 END,permit=?
      WHERE browser_hash=? AND expires_at>${NOW} AND (minute<${MINUTE} OR (minute=${MINUTE} AND used<?))
      RETURNING 1 AS admitted`).bind(bind[1],bind[0],CALLS_PER_MIN);
    const active = db.prepare(`SELECT 1 AS active FROM evo_mvp_task_sessions
      WHERE browser_hash=? AND expires_at>${NOW}`).bind(bind[0]);
    const work = list ? directory(db,bind,cursor) : id ? detail(db,bind,id,false) : create(db,bind,submission);
    const batch = await db.batch([charge,active,...work]);
    if (!batch.every(r=>r.success)) return unavailable();
    const [gate,state,...results] = batch;
    if (!gate.results.length) return state.results.length ? busy() : await denied();
    if (post) return receipt(submission,results);
    const first = results[0].results, second = results[1]?.results??[];
    if (list) {
      const directory=directoryResult(first,second);
      if (!cursor) {
        const state=await emptyDirectoryObservation(db,env.EVO_AGENT_MVP_SWARMS_ENABLED==='1');
        if (state&&(!directory.items.length||state==='pending')) directory.observation_state=state;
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
        const [result]=await db.batch([detail(db,bind,id,true)[1]]);
        return result?.success && Array.isArray(result.results) ? result.results : undefined;
      });
      if (overlay?.length===second.length && overlay.every((row,i)=>row.id===second[i].id)) replies=overlay;
    }
    return json(200,{...first[0],replies});
  } catch { return unavailable(); }
}

import { detectSwarmCandidates, MVP_SWARM_LIMITS, detectSwarmFromSpans, collectSwarmReplyCounts, detectSwarmReplyCounts } from './swarm-detector.mjs';
// Durably page ordinary interaction metadata; never read reply bodies or task rows.
const RAW_PAGE=256, SPAN_PAGE=512, CHUNK=8;
const NOW="(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const GATE=`EXISTS(SELECT 1 FROM evo_mvp_swarm_ticks WHERE singleton=1 AND fence=?
  AND lease_until>${NOW} AND observed_at=? AND consumed_seq=?)`;
const readyDBs=new WeakSet();
const invalid=()=>new Error('swarm_scan_incomplete');
export async function hasSwarmScan(db,getBatch) {
  if(readyDBs.has(db))return true;
  const [tables]=await getBatch(db,[db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
    AND name IN ('evo_mvp_swarm_scan','evo_mvp_swarm_scan_pair')`).bind()]);
  if(!tables.length)return false;
  if(tables.length!==2)throw invalid();
  readyDBs.add(db);
  return true;
}

export async function swarmReplyCountsState(db,getBatch){
  const [rows]=await getBatch(db,[db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('evo_mvp_swarm_count_cursor','evo_mvp_swarm_count_pair')").bind()]);
  if(rows.length!==0&&rows.length!==2)throw invalid();
  return rows.length===2;
}

async function advancePage(db,getBatch,stmt,g,run,windowMs) {
  const [raw]=await getBatch(db,[stmt(`WITH page AS MATERIALIZED (
    SELECT seq,created_at,agent_id,parent_post_id FROM evo_mvp_replies INDEXED BY evo_mvp_replies_detection_time
    WHERE created_at>=? AND created_at<? AND (created_at,seq)>(?,?) AND seq<=?
    ORDER BY created_at,seq LIMIT ${RAW_PAGE}
  ) SELECT page_size.expected,q.seq,q.created_at,q.agent_id AS src,p.agent_id AS dst,p.created_at AS parent_at,
    a.enrolled_at AS src_enrolled,z.enrolled_at AS dst_enrolled
  FROM (SELECT count(*) AS expected FROM page) page_size LEFT JOIN page q ON true
    LEFT JOIN evo_mvp_posts p ON p.id=q.parent_post_id
    LEFT JOIN evo_mvp_agents a ON a.agent_id=q.agent_id LEFT JOIN evo_mvp_agents z ON z.agent_id=p.agent_id
  ORDER BY q.created_at,q.seq`,run.cut_ms-windowMs,run.cut_ms,run.cursor_at,run.cursor_seq,run.hi)]);
  const expected=raw[0]?.expected;
  // An explicit empty sentinel distinguishes a complete empty page from a
  // failed adapter that silently returned no rows or dropped part of a page.
  if(!Number.isSafeInteger(expected)||expected<0||expected>RAW_PAGE||
    (expected===0?(raw.length!==1||raw[0].seq!==null):
      (raw.length!==expected||raw.some(r=>r.expected!==expected))))throw invalid();
  const rows=expected===0?[]:raw;
  const byPair=new Map(), countEvents=[];
  let priorAt=run.cursor_at,priorSeq=run.cursor_seq;
  for(const row of rows){
    const at=row.created_at, seq=row.seq;
    if(!Number.isSafeInteger(at)||!Number.isSafeInteger(seq)||at>=run.cut_ms||
      at<priorAt||(at===priorAt&&seq<=priorSeq))throw invalid();
    priorAt=at;priorSeq=seq;
    if(seq>run.hi||!row.src||!row.dst||row.src===row.dst||
      !Number.isSafeInteger(row.src_enrolled)||!Number.isSafeInteger(row.dst_enrolled)||
      !Number.isSafeInteger(row.parent_at)||row.src_enrolled>at||
      row.dst_enrolled>row.parent_at||row.parent_at>at)continue;
    if(run.counts)countEvents.push({from:row.src,to:row.dst});
    const k=JSON.stringify([row.src,row.dst]), known=byPair.get(k);
    if(known){known[2]=Math.min(known[2],at);known[3]=Math.max(known[3],at);}
    else byPair.set(k,[row.src,row.dst,at,at]);
  }
  const done=Number(rows.length<RAW_PAGE), tag=crypto.randomUUID();
  const [[receipt]]=await getBatch(db,[
    stmt(`UPDATE evo_mvp_swarm_scan SET cursor_at=?,cursor_seq=?,done=?,page_token=?
      WHERE run_id=? AND done=0 AND cursor_at=? AND cursor_seq=? AND ${GATE} RETURNING run_id`,
      priorAt,priorSeq,done,tag,run.run_id,run.cursor_at,run.cursor_seq,...g),
    stmt(`INSERT INTO evo_mvp_swarm_scan_pair(run_id,src,dst,min_at,max_at)
      SELECT ?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),
        json_extract(value,'$[2]'),json_extract(value,'$[3]') FROM json_each(?)
      WHERE EXISTS (SELECT 1 FROM evo_mvp_swarm_scan WHERE run_id=? AND page_token=?)
      ON CONFLICT(run_id,src,dst) DO UPDATE SET min_at=min(min_at,excluded.min_at),max_at=max(max_at,excluded.max_at)`,
      run.run_id,JSON.stringify([...byPair.values()]),run.run_id,tag),
    ...(run.counts?[
      stmt(`INSERT INTO evo_mvp_swarm_count_pair(run_id,a,b,ab,ba,first_dir,last_dir,switches)
        SELECT ?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),
          json_extract(value,'$[3]'),json_extract(value,'$[4]'),json_extract(value,'$[5]'),json_extract(value,'$[6]')
        FROM json_each(?) WHERE EXISTS (SELECT 1 FROM evo_mvp_swarm_scan WHERE run_id=? AND page_token=?)
        ON CONFLICT(run_id,a,b) DO UPDATE SET ab=min(2,ab+excluded.ab),ba=min(2,ba+excluded.ba),
          switches=min(3,switches+excluded.switches+(last_dir<>excluded.first_dir)),last_dir=excluded.last_dir`,
        run.run_id,JSON.stringify(collectSwarmReplyCounts(countEvents)),run.run_id,tag),
      stmt(`UPDATE evo_mvp_swarm_count_cursor SET cursor_at=?,cursor_seq=?
        WHERE run_id=? AND EXISTS (SELECT 1 FROM evo_mvp_swarm_scan WHERE run_id=? AND page_token=?)`,
        priorAt,priorSeq,run.run_id,run.run_id,tag)
    ]:[]),
  ]);
  if(receipt?.run_id!==run.run_id)throw invalid();
  return {...run,cursor_at:priorAt,cursor_seq:priorSeq,done};
}

export async function advanceSwarmScan(db,claim,windowMs,tickRate,getBatch) {
  const stmt=(s,...p)=>db.prepare(s).bind(...p);
  const {fence,observed_at,hi,previous_at,consumed_seq}=claim, g=[fence,previous_at,consumed_seq];
  // A run was committed, superseded by an earlier registry update, or fell
  // out of its entire evidence window. Remove only derived metadata in pages.
  const counts=claim.countSupport;
  const mismatch=counts?` OR NOT EXISTS(SELECT 1 FROM evo_mvp_swarm_count_cursor v
    WHERE v.run_id=r.run_id AND v.cursor_at=r.cursor_at AND v.cursor_seq=r.cursor_seq)`:'';
  const stale=`(base_at<>? OR base_seq<>? OR cut_ms<=?${mismatch}) AND ${GATE}`;
  const staleArgs=[previous_at,consumed_seq,observed_at-windowMs,...g];
  await getBatch(db,[
    ...(counts?[stmt(`DELETE FROM evo_mvp_swarm_count_pair WHERE (run_id,a,b) IN (
      SELECT p.run_id,p.a,p.b FROM evo_mvp_swarm_scan r
      JOIN evo_mvp_swarm_count_pair p ON p.run_id=r.run_id WHERE ${stale}
      ORDER BY p.run_id,p.a,p.b LIMIT ${SPAN_PAGE})`,...staleArgs)]:[]),
    stmt(`DELETE FROM evo_mvp_swarm_scan_pair WHERE (run_id,src,dst) IN (
      SELECT p.run_id,p.src,p.dst FROM evo_mvp_swarm_scan r
      JOIN evo_mvp_swarm_scan_pair p ON p.run_id=r.run_id WHERE ${stale}
      ORDER BY p.run_id,p.src,p.dst LIMIT ${SPAN_PAGE})`,...staleArgs),
    stmt(`DELETE FROM evo_mvp_swarm_scan AS r WHERE ${stale}
      AND NOT EXISTS(SELECT 1 FROM evo_mvp_swarm_scan_pair d WHERE d.run_id=r.run_id)
      ${counts?'AND NOT EXISTS(SELECT 1 FROM evo_mvp_swarm_count_pair d WHERE d.run_id=r.run_id)':''}`,...staleArgs),
  ]);
  const newRun=crypto.randomUUID();
  const results=await getBatch(db,[
    stmt(`INSERT INTO evo_mvp_swarm_scan(singleton,run_id,cut_ms,hi,cursor_at,cursor_seq,base_at,base_seq)
      SELECT 1,?,?,?,?,0,?,? WHERE ? < ? AND ${GATE}
      AND EXISTS(SELECT 1 FROM evo_mvp_swarm_ticks WHERE singleton=1 AND attempted_at<=${NOW}-?)
      ON CONFLICT(singleton) DO NOTHING`,
      newRun,observed_at,hi,observed_at-windowMs,previous_at,consumed_seq,consumed_seq,hi,...g,tickRate),
    stmt(`UPDATE evo_mvp_swarm_ticks SET attempted_at=? WHERE singleton=1 AND fence=?
      AND EXISTS(SELECT 1 FROM evo_mvp_swarm_scan WHERE singleton=1 AND run_id=?)`,
      observed_at-1,fence,newRun),
    ...(counts?[stmt(`INSERT INTO evo_mvp_swarm_count_cursor(run_id,cursor_at,cursor_seq)
      SELECT run_id,cursor_at,cursor_seq FROM evo_mvp_swarm_scan WHERE run_id=? AND ${GATE}`,newRun,...g)]:[]),
    stmt(`SELECT run_id,cut_ms,hi,cursor_at,cursor_seq,done FROM evo_mvp_swarm_scan AS r
      WHERE singleton=1 AND base_at=? AND base_seq=? AND cut_ms>? AND ${GATE}
      ${counts?`AND EXISTS(SELECT 1 FROM evo_mvp_swarm_count_cursor v
        WHERE v.run_id=r.run_id AND v.cursor_at=r.cursor_at AND v.cursor_seq=r.cursor_seq)`:''}`,previous_at,consumed_seq,observed_at-windowMs,...g),
  ]);
  const [found]=results.at(-1);
  if(!found)return {state:'pending'};
  let run={...found,counts};
  if(![run.cut_ms,run.hi,run.cursor_at,run.cursor_seq].every(Number.isSafeInteger)||
    run.cut_ms>observed_at||run.hi>hi||run.hi<=consumed_seq||(run.done!==0&&run.done!==1))throw invalid();
  for(let i=0;i<CHUNK&&run.done===0;i++)run=await advancePage(db,getBatch,stmt,g,run,windowMs);
  return run.done ? {state:'complete',run} : {state:'pending'};
}

export async function readSwarmSpans(db,run,getBatch) {
  const stmt=(sql,...p)=>db.prepare(sql).bind(...p);
  // The finish checks a count as well as the continuation. A truncated
  // response cannot be taken for a complete empty remainder.
  const [[scope]]=await getBatch(db,[stmt(`SELECT ${NOW} AS clock,
    (SELECT count(*) FROM evo_mvp_swarm_scan_pair WHERE run_id=?) AS expected`,run.run_id)]);
  if(!scope||!Number.isSafeInteger(scope.clock)||!Number.isSafeInteger(scope.expected))throw invalid();
  const spans=[]; let key=['',''],seen=0;
  for(;;){
    const [rows]=await getBatch(db,[stmt(`WITH page AS MATERIALIZED (
      SELECT src,dst,min_at,max_at FROM evo_mvp_swarm_scan_pair
      WHERE run_id=? AND (src,dst)>(?,?) ORDER BY src,dst LIMIT ${SPAN_PAGE}
    ) SELECT p.*,a.agent_id AS src_live,z.agent_id AS dst_live FROM page p
      LEFT JOIN evo_mvp_agents a ON a.agent_id=p.src AND a.revoked_at IS NULL
        AND a.enrolled_at<=? AND a.expires_at>?
      LEFT JOIN evo_mvp_agents z ON z.agent_id=p.dst AND z.revoked_at IS NULL
        AND z.enrolled_at<=? AND z.expires_at>? ORDER BY p.src,p.dst`,
      run.run_id,...key,run.cut_ms,scope.clock,run.cut_ms,scope.clock)]);
    for(const row of rows){
      if(typeof row.src!=='string'||typeof row.dst!=='string'||row.src<key[0]||
       (row.src===key[0]&&row.dst<=key[1]))throw invalid();
      key=[row.src,row.dst];seen++;
      if(row.src_live&&row.dst_live)spans.push({from:row.src,to:row.dst,first:row.min_at,last:row.max_at});
    }
    if(rows.length<SPAN_PAGE)break;
  }
  if(seen!==scope.expected)throw invalid();
  return spans;
}

export async function readSwarmReplyCounts(db,run,getBatch) {
  const stmt=(sql,...p)=>db.prepare(sql).bind(...p);
  // The finish checks a count as well as the continuation. A truncated
  // response cannot be taken for a complete empty remainder.
  const [[scope]]=await getBatch(db,[stmt(`SELECT ${NOW} AS clock,
    (SELECT count(*) FROM evo_mvp_swarm_count_pair WHERE run_id=?) AS expected`,run.run_id)]);
  if(!scope||!Number.isSafeInteger(scope.clock)||!Number.isSafeInteger(scope.expected))throw invalid();
  const spans=[]; let key=['',''],seen=0;
  for(;;){
    const [rows]=await getBatch(db,[stmt(`WITH page AS MATERIALIZED (
      SELECT a AS src,b AS dst,ab,ba,first_dir,last_dir,switches FROM evo_mvp_swarm_count_pair
      WHERE run_id=? AND (a,b)>(?,?) ORDER BY a,b LIMIT ${SPAN_PAGE}
    ) SELECT p.*,a.agent_id AS src_live,z.agent_id AS dst_live FROM page p
      LEFT JOIN evo_mvp_agents a ON a.agent_id=p.src AND a.revoked_at IS NULL
        AND a.enrolled_at<=? AND a.expires_at>?
      LEFT JOIN evo_mvp_agents z ON z.agent_id=p.dst AND z.revoked_at IS NULL
        AND z.enrolled_at<=? AND z.expires_at>? ORDER BY p.src,p.dst`,
      run.run_id,...key,run.cut_ms,scope.clock,run.cut_ms,scope.clock)]);
    for(const row of rows){
      if(typeof row.src!=='string'||typeof row.dst!=='string'||row.src<key[0]||
       (row.src===key[0]&&row.dst<=key[1]))throw invalid();
      key=[row.src,row.dst];seen++;
      if(row.src_live&&row.dst_live)spans.push([row.src,row.dst,row.ab,row.ba,row.first_dir,row.last_dir,row.switches]);
    }
    if(rows.length<SPAN_PAGE)break;
  }
  if(seen!==scope.expected)throw invalid();
  return spans;
}

// Indexed, resumable registry census for one already-complete ordinary reply run.
const CLOCK="(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const EPOCH="coalesce((SELECT version FROM evo_mvp_swarm_registry_epoch WHERE singleton=1),0)";
const PAGE=64, CHUNK=2, CLEAN=512;
const GATE=`EXISTS(SELECT 1 FROM evo_mvp_swarm_scan r JOIN evo_mvp_swarm_ticks t ON t.singleton=1
  WHERE r.run_id=? AND r.cut_ms=? AND r.hi=? AND r.done=1 AND r.base_at=t.observed_at
    AND r.base_seq=t.consumed_seq AND t.fence=? AND t.lease_until>${CLOCK})`;
const LIVE="active=1 AND (automatic=0 OR updated_at>?)";
const LIVE_GROUP="g.active=1 AND (g.automatic=0 OR g.updated_at>?)";
const schemas=new WeakSet();
const invalid=()=>new Error('swarm_registry_incomplete');

export async function registryScanAvailable(db,getBatch) {
  if(schemas.has(db))return true;
  const [rows]=await getBatch(db,[db.prepare(`SELECT name FROM sqlite_schema WHERE
    (type='table' AND name IN ('evo_mvp_swarm_registry_epoch','evo_mvp_swarm_registry_scan','evo_mvp_swarm_registry_rows'))
    OR (type='trigger' AND name IN ('evo_mvp_swarm_registry_group_insert','evo_mvp_swarm_registry_group_update',
      'evo_mvp_swarm_registry_group_delete','evo_mvp_swarm_registry_member_insert',
      'evo_mvp_swarm_registry_member_update','evo_mvp_swarm_registry_member_delete'))`).bind()]);
  if(!rows.length)return false;
  if(rows.length!==9)throw invalid();
  schemas.add(db);
  return true;
}

export async function advanceRegistryScan(db,run,claim,cutoff,getBatch) {
  const stmt=(sql,...params)=>db.prepare(sql).bind(...params);
  if(!await registryScanAvailable(db,getBatch))return {state:'legacy'};
  const gate=[run.run_id,run.cut_ms,run.hi,claim.fence];
  // Restart only the registry snapshot if a roster changed. The ordinary
  // reply pages and their fixed cutoff/frontier remain available.
  await getBatch(db,[
    stmt(`DELETE FROM evo_mvp_swarm_registry_rows WHERE (run_id,swarm_id) IN (
      SELECT p.run_id,p.swarm_id FROM evo_mvp_swarm_registry_scan r JOIN evo_mvp_swarm_registry_rows p USING(run_id)
      WHERE r.run_id=? AND r.epoch<>${EPOCH} AND ${GATE} ORDER BY p.swarm_id LIMIT ${CLEAN})`,run.run_id,...gate),
    stmt(`DELETE FROM evo_mvp_swarm_registry_scan WHERE run_id=? AND epoch<>${EPOCH} AND ${GATE}
      AND NOT EXISTS(SELECT 1 FROM evo_mvp_swarm_registry_rows p WHERE p.run_id=evo_mvp_swarm_registry_scan.run_id)`,run.run_id,...gate),
  ]);
  const [,[start]]=await getBatch(db,[
    stmt(`INSERT INTO evo_mvp_swarm_registry_scan(run_id,epoch) SELECT ?,${EPOCH}
      WHERE ${GATE} ON CONFLICT(run_id) DO NOTHING`,run.run_id,...gate),
    stmt(`SELECT run_id,epoch,cursor,rows_seen,done FROM evo_mvp_swarm_registry_scan
      WHERE run_id=? AND epoch=${EPOCH} AND ${GATE}`,run.run_id,...gate),
  ]);
  if(!start)return {state:'pending'};
  let progress=start;
  for(let i=0;i<CHUNK && progress.done===0;i++){
    const tag=crypto.randomUUID();
    const [[page],,[size]]=await getBatch(db,[
      stmt(`WITH next AS MATERIALIZED (
        SELECT swarm_id FROM evo_mvp_swarms WHERE ${LIVE} AND swarm_id>? ORDER BY swarm_id LIMIT ${PAGE}
      ) UPDATE evo_mvp_swarm_registry_scan SET page_start=cursor,
        cursor=coalesce((SELECT max(swarm_id) FROM next),cursor),page_count=(SELECT count(*) FROM next),
        rows_seen=rows_seen+(SELECT count(*) FROM next),done=(SELECT count(*)<${PAGE} FROM next),page_token=?
      WHERE run_id=? AND cursor=? AND done=0 AND epoch=${EPOCH} AND ${GATE}
      RETURNING run_id,epoch,cursor,rows_seen,page_count,done`,cutoff,progress.cursor,tag,run.run_id,progress.cursor,...gate),
      stmt(`INSERT INTO evo_mvp_swarm_registry_rows(run_id,swarm_id,revision)
        SELECT r.run_id,g.swarm_id,g.revision FROM evo_mvp_swarm_registry_scan r
        JOIN evo_mvp_swarms g ON g.swarm_id>r.page_start AND g.swarm_id<=r.cursor
        WHERE r.run_id=? AND r.page_token=? AND ${LIVE_GROUP}`,run.run_id,tag,cutoff),
      stmt(`SELECT count(p.swarm_id) AS n FROM evo_mvp_swarm_registry_scan r
        LEFT JOIN evo_mvp_swarm_registry_rows p ON p.run_id=r.run_id AND p.swarm_id>r.page_start AND p.swarm_id<=r.cursor
        WHERE r.run_id=? AND r.page_token=?`,run.run_id,tag),
    ]);
    if(!page)return {state:'pending'};
    if(page.run_id!==run.run_id||page.epoch!==progress.epoch||!Number.isSafeInteger(page.page_count)||
      page.page_count<0||page.page_count>PAGE||page.rows_seen!==progress.rows_seen+page.page_count||
      page.done!==Number(page.page_count<PAGE)||size?.n!==page.page_count||
      (page.page_count>0?page.cursor<=progress.cursor:page.cursor!==progress.cursor))throw invalid();
    progress=page;
  }
  if(progress.done!==1)return {state:'pending'};
  const [[check]]=await getBatch(db,[stmt(`SELECT t.rows_seen,
    (SELECT count(*) FROM evo_mvp_swarm_registry_rows d WHERE d.run_id=t.run_id) AS recorded,
    (SELECT count(*) FROM evo_mvp_swarms WHERE ${LIVE}) AS actual
    FROM evo_mvp_swarm_registry_scan t WHERE t.run_id=? AND t.done=1 AND t.epoch=${EPOCH} AND ${GATE}`,
    cutoff,run.run_id,...gate)]);
  if(!check||check.rows_seen!==progress.rows_seen||check.recorded!==check.rows_seen||check.actual!==check.rows_seen)throw invalid();
  return {state:'complete',registry:progress};
}

export async function readRelatedSwarmRegistry(db,stage,candidates,observedAt,getBatch) {
  const stmt=(sql,...params)=>db.prepare(sql).bind(...params);
  const actors=JSON.stringify([...new Set(candidates.flatMap(c=>c.agent_ids))].sort());
  const RELATED=`WITH wanted AS MATERIALIZED (SELECT value AS actor FROM json_each(?)),
    relevant AS MATERIALIZED (
      SELECT r.swarm_id,r.revision FROM wanted w JOIN evo_mvp_swarm_members m ON m.agent_id=w.actor
      JOIN evo_mvp_swarm_registry_rows r ON r.swarm_id=m.swarm_id AND r.revision=m.revision
        AND r.run_id=? GROUP BY r.swarm_id,r.revision HAVING count(*)>=2
      UNION
      SELECT r.swarm_id,r.revision FROM evo_mvp_swarm_registry_rows r JOIN evo_mvp_swarms s USING(swarm_id,revision)
      WHERE r.run_id=? AND s.automatic=1 AND s.updated_at=?
    ) `;
  const scope=[actors,stage.run_id,stage.run_id,stage.cutoff+1];
  const [summary]=await getBatch(db,[stmt(RELATED+`SELECT
    (SELECT count(*) FROM relevant) AS expected,
    EXISTS(SELECT 1 FROM evo_mvp_swarm_registry_rows r JOIN evo_mvp_swarms s USING(swarm_id,revision)
      WHERE r.run_id=? AND s.automatic=1 AND s.updated_at>=?) AS future_auto,
    EXISTS(SELECT 1 FROM evo_mvp_swarm_registry_rows r WHERE r.run_id=?
      AND (SELECT count(*) FROM evo_mvp_swarm_members x WHERE x.swarm_id=r.swarm_id AND x.revision=r.revision)<2) AS incomplete
    WHERE ${EPOCH}=?`,...scope,stage.run_id,observedAt,stage.run_id,stage.epoch)]);
  const meta=summary[0];
  if(!meta||!Number.isSafeInteger(meta.expected)||meta.expected<0||meta.future_auto)throw invalid();
  const rows=[];
  let cursor='';
  while(rows.length<meta.expected) {
    const [page]=await getBatch(db,[stmt(RELATED+`SELECT s.*,(SELECT json_group_array(agent_id) FROM (
      SELECT agent_id FROM evo_mvp_swarm_members WHERE swarm_id=s.swarm_id AND revision=s.revision ORDER BY agent_id)) AS roster
      FROM relevant r JOIN evo_mvp_swarms s USING(swarm_id,revision)
      WHERE r.swarm_id>? AND ${EPOCH}=? ORDER BY r.swarm_id LIMIT ${PAGE}`,...scope,cursor,stage.epoch)]);
    const expected=Math.min(PAGE,meta.expected-rows.length);
    if(page.length!==expected)throw invalid();
    for(const r of page){
      if(r.swarm_id<=cursor)throw invalid();
      cursor=r.swarm_id;rows.push(r);
    }
  }
  return {rows,incomplete:meta.incomplete===1};
}

export function completeRegistryFence() {
  return `EXISTS(SELECT 1 FROM evo_mvp_swarm_registry_scan
    WHERE run_id=? AND done=1 AND epoch=? AND epoch=${EPOCH} AND rows_seen=?)`;
}

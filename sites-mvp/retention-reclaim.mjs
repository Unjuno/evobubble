// Isolated same-DB maintenance primitive. Not called by the hosted Worker.
const tables=[
  ['evo_mvp_swarm_count_pair',['run_id','a','b']],
  ['evo_mvp_swarm_scan_pair',['run_id','src','dst']],
  ['evo_mvp_swarm_registry_rows',['run_id','swarm_id']],
];
export async function reclaimTerminalDerived(db,{runId,fence,limit,enabled=false}) {
  if(enabled!==true)return {attempted:false,deleted:0};
  if(typeof runId!=='string'||!runId||typeof fence!=='string'||!fence||
    !Number.isSafeInteger(limit)||limit<1||limit>256)throw new TypeError('Invalid reclaim request');
  const statements=tables.map(([name,cols])=>{
    const key=cols.join(',');
    return db.prepare(`DELETE FROM ${name} WHERE (${key}) IN (
      SELECT ${cols.map(c=>'d.'+c).join(',')} FROM ${name} d
      JOIN evo_mvp_swarm_scan r ON r.run_id=d.run_id
      JOIN evo_mvp_swarm_ticks t ON t.singleton=1
      WHERE r.run_id=? AND r.done=1 AND t.fence=?
      AND t.lease_until>(CAST(strftime('%s','now') AS INTEGER)*1000+
            CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
      AND t.consumed_seq>=r.hi AND t.observed_at>=r.cut_ms
      AND (t.observed_at<>r.base_at OR t.consumed_seq<>r.base_seq)
      ORDER BY ${cols.map(c=>'d.'+c).join(',')} LIMIT ?
    )`).bind(runId,fence,limit);
  });
  const receipts=await db.batch(statements);
  if(!Array.isArray(receipts)||receipts.length!==statements.length||
      receipts.some(r=>r?.success!==true||!Number.isSafeInteger(r.meta?.changes)||r.meta.changes<0||r.meta.changes>limit))
    throw new Error('Unconfirmed reclaim outcome');
  return {attempted:true,deleted:receipts.reduce((n,r)=>n+r.meta.changes,0)};
}

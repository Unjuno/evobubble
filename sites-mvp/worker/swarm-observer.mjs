import { detectSwarmCandidates, MVP_SWARM_LIMITS, detectSwarmFromSpans, collectSwarmReplyCounts, detectSwarmReplyCounts } from './swarm-detector.mjs';
import { hasSwarmScan, advanceSwarmScan, readSwarmSpans, readSwarmReplyCounts, swarmReplyCountsState } from './swarm-scan.mjs';
import { planSwarmContinuity } from './swarm-continuity.mjs';
import { registryScanAvailable, advanceRegistryScan, readRelatedSwarmRegistry, completeRegistryFence } from './swarm-registry-scan.mjs';

// An optional Worker-internal operation. The committed ordinary reply sequence
// is the durable work signal; never make the reply depend on this migration.
const {events:REPLY_CAP,registryPage:REGISTRY_PAGE,freshMs:GROUP_FRESH_MS,
  windowMs:WINDOW,attemptMs:TICK_RATE}=MVP_SWARM_LIMITS;
const LEASE_MS=60_000;
const CLOCK="(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const HIGH_SEQ="(SELECT coalesce(max(seq),0) FROM evo_mvp_replies)";
const SCAN_OPEN='EXISTS(SELECT 1 FROM evo_mvp_swarm_scan WHERE singleton=1)';
const CLAIMED="EXISTS (SELECT 1 FROM evo_mvp_swarm_ticks WHERE singleton=1 AND fence=? AND observed_at=? AND lease_until=0)";
const untrusted=()=>new Error('swarm_snapshot_unavailable');
function observationWarning(event,reason,dimension) {
  // Log no request body, ticket, actor, group, or group membership.
  try { console.warn(JSON.stringify({event,reason,dimension})); } catch {}
}
function deferAtCapacity(dimension) {
  observationWarning('swarm_observation_partial','capacity_limit',dimension);
  return false;
}

function rosterKey(agents) { return JSON.stringify([...agents].sort()); }
function sharesMultipleMembers(a,b) {
  const roster=new Set(a);
  let shared=0;
  return b.some(agent=>roster.has(agent) && ++shared>1);
}

function getBatch(db, queries) {
  return db.batch(queries).then(results=>{
    if (results.length!==queries.length||results.some(x=>!x?.success||!Array.isArray(x.results))) throw untrusted();
    return results.map(x=>x.results);
  });
}

// Read and apply only the groups related to observed candidates when the
// complete-snapshot fast path cannot fit. No missing group can imply retirement.
function partialRegistrySql() {
  return `WITH wanted AS MATERIALIZED (
    SELECT json_extract(value,'$[0]') AS new_id,json_extract(value,'$[1]') AS label,
      json_extract(value,'$[2]') AS roster FROM json_each(?)
  ), actors AS MATERIALIZED (
    SELECT w.new_id,e.value AS agent_id FROM wanted w CROSS JOIN json_each(w.roster) e
  ), eligible AS MATERIALIZED (
    SELECT w.* FROM wanted w WHERE NOT EXISTS (
      SELECT 1 FROM actors t LEFT JOIN evo_mvp_agents a ON a.agent_id=t.agent_id
        AND a.revoked_at IS NULL AND a.enrolled_at<=? AND a.expires_at>${CLOCK}
      WHERE t.new_id=w.new_id AND a.agent_id IS NULL
    )
  ), shared AS MATERIALIZED (
    SELECT w.new_id,s.swarm_id,s.revision,s.updated_at,s.automatic
    FROM eligible w JOIN actors x ON x.new_id=w.new_id
    JOIN evo_mvp_swarm_members m ON m.agent_id=x.agent_id
    JOIN evo_mvp_swarms s ON s.swarm_id=m.swarm_id AND s.revision=m.revision AND s.active=1
    GROUP BY w.new_id,s.swarm_id HAVING count(*)>=2
  ), scored AS MATERIALIZED (
    SELECT s.*,w.roster IS (SELECT json_group_array(agent_id) FROM (
      SELECT agent_id FROM evo_mvp_swarm_members WHERE swarm_id=s.swarm_id AND revision=s.revision
      ORDER BY agent_id)) AS exact
    FROM shared s JOIN eligible w ON w.new_id=s.new_id
  ) `;
}

async function applyPartialRegistry(stmt,db,{candidates,observed_at,previous_at,consumed_seq,fence,cutoff,reason}) {
  const plan=JSON.stringify(candidates.map(c=>[crypto.randomUUID().replaceAll('-',''),c.label,rosterKey(c.agent_ids)]));
  const gate=[fence,observed_at];
  // Fresh/expired identities, new manual rows and eligibility are all checked
  // in the very transaction that mutates the registry. The claim also fences
  // all proposed new IDs; no preexisting row can satisfy the append branch.
  const [[receipt]]=await getBatch(db,[
    stmt(`UPDATE evo_mvp_swarm_ticks SET observed_at=?,lease_until=0
      WHERE singleton=1 AND fence=? AND lease_until>${CLOCK} AND observed_at=? AND consumed_seq=?
      AND NOT EXISTS(SELECT 1 FROM json_each(?) c JOIN evo_mvp_swarms s ON s.swarm_id=json_extract(c.value,'$[0]'))
      RETURNING observed_at`,observed_at,fence,previous_at,consumed_seq,plan),
    stmt(partialRegistrySql()+`, ranked AS (
      SELECT s.*,row_number() OVER (PARTITION BY s.new_id ORDER BY s.updated_at DESC,s.swarm_id) AS n
      FROM scored s WHERE s.automatic=1 AND s.exact=1 AND s.updated_at>? AND s.updated_at<?
      AND NOT EXISTS(SELECT 1 FROM scored m WHERE m.new_id=s.new_id AND m.exact=1 AND m.automatic=0)
    ) UPDATE evo_mvp_swarms SET updated_at=?
      WHERE swarm_id IN (SELECT swarm_id FROM ranked WHERE n=1) AND ${CLAIMED}`,plan,observed_at,cutoff,observed_at,observed_at,...gate),
    stmt(partialRegistrySql()+`INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active,automatic)
      SELECT w.new_id,1,w.label,?,1,1 FROM eligible w
      WHERE ${CLAIMED} AND NOT EXISTS(SELECT 1 FROM scored s
        WHERE s.new_id=w.new_id AND (s.automatic=0 OR s.updated_at>? OR s.exact=1))`,plan,observed_at,observed_at,...gate,cutoff),
    stmt(`INSERT INTO evo_mvp_swarm_members(swarm_id,revision,agent_id)
      SELECT s.swarm_id,1,m.value FROM json_each(?) c
      JOIN evo_mvp_swarms s ON s.swarm_id=json_extract(c.value,'$[0]') AND s.revision=1
        AND s.automatic=1 AND s.updated_at=? AND s.active=1
      CROSS JOIN json_each(json_extract(c.value,'$[2]')) m WHERE ${CLAIMED}`,plan,observed_at,...gate),
  ]);
  observationWarning('swarm_observation_partial','incomplete_snapshot',reason);
  return receipt?.observed_at===observed_at;
}

// An authorized ordinary read may resume work left by a prior reply. Idle
// checks only read the durable high-water mark; they do not create a tick.
async function readyCountScan(db){
  const scan=await hasSwarmScan(db,getBatch);
  const counts=await swarmReplyCountsState(db,getBatch);
  return scan&&counts;
}
export async function observePendingSwarm(db) {
  const scan=await readyCountScan(db);
  const [[ready]]=await getBatch(db,[db.prepare(`SELECT 1 AS ready FROM (SELECT ${HIGH_SEQ} AS hi) r
    LEFT JOIN evo_mvp_swarm_ticks t ON t.singleton=1
    WHERE COALESCE(t.lease_until,0)<=${CLOCK}
      AND ((COALESCE(t.consumed_seq,0)<r.hi AND COALESCE(t.attempted_at,0)<=${CLOCK}-?)
      ${scan?'OR '+SCAN_OPEN:''})`).bind(TICK_RATE)]);
  return ready ? observeCountedReplies(db,scan) : false;
}

export async function observeOrdinaryReply(db) {
  return observeCountedReplies(db,await readyCountScan(db));
}

async function observeCountedReplies(db,scan) {
  const fence=crypto.randomUUID();
  const stmt=(sql,...bind)=>db.prepare(sql).bind(...bind);
  // Fresh installations start without a checkpoint. Initialize and claim in
  // one D1 batch, after the durable ordinary reply, without mutating an existing fence.
  const [,[claim]]=await getBatch(db,[
    stmt(`INSERT INTO evo_mvp_swarm_ticks(singleton) SELECT 1 WHERE ${HIGH_SEQ}>0
      ON CONFLICT(singleton) DO NOTHING`),
    stmt(`UPDATE evo_mvp_swarm_ticks SET fence=?,lease_until=${CLOCK}+?,
    attempted_at=${scan?'attempted_at':CLOCK} WHERE singleton=1 AND lease_until<=${CLOCK}
    AND ((attempted_at<=${CLOCK}-? AND consumed_seq<${HIGH_SEQ}) ${scan?'OR '+SCAN_OPEN:''})
    RETURNING ${CLOCK}+1 AS observed_at,observed_at AS previous_at,
    consumed_seq,${HIGH_SEQ} AS hi`,fence,LEASE_MS,TICK_RATE)]);
  if (!claim) return false;
  const {previous_at,consumed_seq}=claim;
  let published=false, observed_at=claim.observed_at, hi=claim.hi, complete=null;
  try {
    if (![observed_at,previous_at,consumed_seq,hi].every(Number.isSafeInteger)||
        observed_at<=WINDOW||(scan?observed_at<previous_at:observed_at<=previous_at)||hi<consumed_seq) throw untrusted();
    if(scan) {
      const progress=await advanceSwarmScan(db,{...claim,fence,countSupport:true},WINDOW,TICK_RATE,getBatch);
      if(progress.state!=='complete')return false;
      complete=progress.run;
      observed_at=complete.cut_ms;hi=complete.hi;
      if(observed_at<=Math.max(previous_at,WINDOW)||hi<=consumed_seq)throw untrusted();
    }
    // Use the same fixed cut for reading and committing. Expired automatic
    // rows stay stored for history, but no longer consume live registry slots.
    const cutoff=observed_at-1-GROUP_FRESH_MS; // observed_at is the inclusive attempt cut plus one.
    const useRegistry=complete&&await registryScanAvailable(db,getBatch);
    const [currentRows,raw=[]]=useRegistry?[]:await getBatch(db,[
      ...(useRegistry?[]:[stmt(`WITH recent AS MATERIALIZED (
        SELECT swarm_id,revision,label,updated_at,active,automatic FROM evo_mvp_swarms
        WHERE active=1 AND (automatic=0 OR updated_at>?) ORDER BY updated_at DESC,swarm_id LIMIT ?
      ) SELECT s.*, (SELECT json_group_array(agent_id) FROM (
          SELECT agent_id FROM evo_mvp_swarm_members WHERE swarm_id=s.swarm_id AND revision=s.revision
          ORDER BY agent_id)) AS roster FROM recent s ORDER BY updated_at DESC,swarm_id`,cutoff,REGISTRY_PAGE+1)]),
      // Compatibility for a database not yet migrated to durable scan state.
      ...(!complete?[stmt(`WITH recent AS MATERIALIZED (
        SELECT seq,parent_post_id,agent_id,created_at FROM evo_mvp_replies INDEXED BY evo_mvp_replies_detection_time
        WHERE created_at>=? AND created_at<? AND seq<=?
        ORDER BY created_at DESC,seq DESC LIMIT ?
      ) SELECT r.seq,r.agent_id AS "from",r.created_at AS "at",p.agent_id AS "to",p.created_at AS parent_at,
        src.enrolled_at AS source_enrolled,dst.enrolled_at AS destination_enrolled
        FROM recent r LEFT JOIN evo_mvp_posts p ON p.id=r.parent_post_id
          LEFT JOIN evo_mvp_agents src ON src.agent_id=r.agent_id AND src.revoked_at IS NULL
            AND src.expires_at>${CLOCK} AND src.enrolled_at<=?
          LEFT JOIN evo_mvp_agents dst ON dst.agent_id=p.agent_id AND dst.revoked_at IS NULL
            AND dst.expires_at>${CLOCK} AND dst.enrolled_at<=?
        ORDER BY r.created_at DESC,r.seq DESC`,
        observed_at-WINDOW,observed_at,hi,REPLY_CAP+1,observed_at,observed_at)]:[]),
    ]);
    const rawTrimmed=!complete && raw.length>REPLY_CAP;
    // Concurrent writes after the claim have a higher seq. They remain dirty;
    // private task records, content, likes and impressions are never read here.
    const events=(rawTrimmed?raw.slice(0,REPLY_CAP):raw).filter(r=>r.seq<=hi && Number.isSafeInteger(r.source_enrolled) &&
      Number.isSafeInteger(r.destination_enrolled) && r.at>=r.source_enrolled &&
      r.parent_at>=r.destination_enrolled && r.parent_at<=r.at)
      .map(({from,to,at,seq})=>({from,to,at,seq}));
    let candidates;
    try { ({candidates}=complete
      ? detectSwarmReplyCounts(await readSwarmReplyCounts(db,complete,getBatch))
      : detectSwarmReplyCounts(collectSwarmReplyCounts(events.filter(e=>e.from!==e.to).sort((a,b)=>a.at-b.at||a.seq-b.seq)))); }
    catch(error){
      if(error instanceof RangeError&&error.message==='swarm_observation_too_large')return deferAtCapacity('detector');
      throw error;
    }
    if(rawTrimmed){
      if(!candidates.length)return deferAtCapacity('events');
      published=await applyPartialRegistry(stmt,db,{candidates,observed_at,previous_at,consumed_seq,fence,cutoff,reason:'events'});
      return published;
    }
    let registry=null, records=currentRows??[];
    if(useRegistry) {
      const stage=await advanceRegistryScan(db,complete,{fence},cutoff,getBatch);
      if(stage.state!=='complete')return false;
      registry={...stage.registry,cutoff};
      const verified=await readRelatedSwarmRegistry(db,registry,candidates,observed_at,getBatch);
      if(verified.incomplete) {
        published=await applyPartialRegistry(stmt,db,{candidates,observed_at,previous_at,consumed_seq,fence,cutoff,reason:'registry_roster'});
        return published;
      }
      records=verified.rows;
    }else if(records.length>REGISTRY_PAGE) {
      published=await applyPartialRegistry(stmt,db,{candidates,observed_at,previous_at,consumed_seq,fence,cutoff,reason:'groups'});
      return published;
    }
    const current=records.map(({roster,...state})=>({...state,agent_ids:JSON.parse(roster)}));
    const currentMap=new Map(current.map(c=>[c.swarm_id,c]));
    const invalidRoster=current.some(c=>c.agent_ids.length<2);
    const automatic=current.filter(c=>c.automatic===1&&c.agent_ids.length>=2);
    if (automatic.some(c=>c.updated_at>=observed_at)) throw untrusted();
    // A manually curated group remains manual even if ordinary replies happen
    // to produce the same roster. Do not retire, adopt, or duplicate it.
    const manual=new Set(current.filter(c=>c.automatic===0).map(c=>rosterKey(c.agent_ids)));
    const plan=planSwarmContinuity({observed_at,current:automatic,
      candidates:candidates.filter(c=>!manual.has(rosterKey(c.agent_ids)))});
    const outputOverflow=current.length+plan.creates.length-plan.retirements.length>REGISTRY_PAGE;
    if (!registry&&(outputOverflow||(invalidRoster&&current.length+plan.creates.length>REGISTRY_PAGE))) {
      published=await applyPartialRegistry(stmt,db,{candidates,observed_at,previous_at,consumed_seq,fence,cutoff,reason:'registry_capacity'});
      return published;
    }
    const degraded=invalidRoster?'registry_roster':null;
    if (degraded) {
      // Never interpret an incomplete roster or detector result as absence.
      // Refresh exact known matches without changing their identity. A novel,
      // unrelated cohort needs complete roster inventory and a free slot.
      // Leave the observation pending: no selected subset replaces a full tick.
      plan.retirements=[];
      plan.updates=plan.updates.filter(c=>rosterKey(c.agent_ids)===rosterKey(currentMap.get(c.swarm_id).agent_ids))
        .map(c=>({...c,label:currentMap.get(c.swarm_id).label}));
      plan.creates=current.length>=REGISTRY_PAGE ? [] : plan.creates
        .filter(c=>!current.some(before=>sharesMultipleMembers(c.agent_ids,before.agent_ids)));
    }
    // An expired exact roster no longer owns a live slot, but an eligible
    // rediscovery can renew its stable ID instead of making a duplicate row.
    // In a partial tick, defer a stale exact roster but keep safe new ones.
    const revived=[];
    if (plan.creates.length) {
      const keys=plan.creates.map(c=>rosterKey(c.agent_ids));
      const [rows]=await getBatch(db,[stmt(`WITH requested AS MATERIALIZED (
        SELECT value AS roster FROM json_each(?)
      ), matched AS MATERIALIZED (
        SELECT q.roster,(SELECT s.swarm_id FROM evo_mvp_swarms s
          WHERE s.active=1 AND s.automatic=1 AND s.updated_at<=?
          AND q.roster=(SELECT json_group_array(agent_id) FROM (
            SELECT agent_id FROM evo_mvp_swarm_members
            WHERE swarm_id=s.swarm_id AND revision=s.revision ORDER BY agent_id))
          ORDER BY s.updated_at DESC,s.swarm_id LIMIT 1) AS id
        FROM requested q
      ) SELECT s.swarm_id,s.revision,s.label,s.updated_at,s.active,s.automatic,m.roster
        FROM matched m JOIN evo_mvp_swarms s ON s.swarm_id=m.id`,JSON.stringify(keys),cutoff)]);
      const byRoster=new Map(rows.map(({roster,...row})=>[roster,{...row,agent_ids:JSON.parse(roster)}]));
      plan.creates=plan.creates.filter(candidate=>{
        const prior=byRoster.get(rosterKey(candidate.agent_ids));
        if (!prior) return true;
        if (degraded) return false;
        revived.push(prior);
        currentMap.set(prior.swarm_id,prior);
        plan.updates.push({
          swarm_id:prior.swarm_id,revision:prior.revision,label:prior.label,
          agent_ids:candidate.agent_ids,observed_at,
        });
        return false;
      });
    }
    if (degraded) {
      plan.creates=plan.creates.slice(0,REGISTRY_PAGE-current.length);
      if (!plan.updates.length&&!plan.creates.length) {
        observationWarning('swarm_observation_partial','incomplete_snapshot',degraded);
        return false;
      }
    }
    const creates=plan.creates.map(c=>({...c,swarm_id:crypto.randomUUID().replaceAll('-',''),revision:1}));
    const updates=plan.updates.map(c=>{
      const old=currentMap.get(c.swarm_id);
      const changed=c.label!==old.label || JSON.stringify(c.agent_ids)!==JSON.stringify([...old.agent_ids].sort());
      if(changed && !Number.isSafeInteger(c.revision+1)) throw untrusted();
      return {...c,revision:c.revision+Number(changed),changed};
    });
    const retires=plan.retirements.map(c=>{
      if(!Number.isSafeInteger(c.revision+1)) throw untrusted();
      return {...c,revision:c.revision+1};
    });
    const alive=[...new Set([...creates,...updates].flatMap(c=>c.agent_ids))];
    const old=[...current,...revived].map(c=>[c.swarm_id,c.revision,c.updated_at,c.label,[...c.agent_ids].sort(),c.automatic]);
    const statements=[stmt(`UPDATE evo_mvp_swarm_ticks SET observed_at=?,consumed_seq=?,lease_until=0
      WHERE singleton=1 AND fence=? AND lease_until>${CLOCK} AND observed_at=? AND consumed_seq=?
      ${complete?'AND EXISTS(SELECT 1 FROM evo_mvp_swarm_scan WHERE run_id=? AND cut_ms=? AND hi=? AND done=1)':''}
      ${registry?'AND '+completeRegistryFence():`AND (SELECT count(*) FROM (SELECT 1 FROM evo_mvp_swarms
        WHERE active=1 AND (automatic=0 OR updated_at>?) LIMIT ${REGISTRY_PAGE+1}))=?`}
      AND NOT EXISTS (SELECT 1 FROM json_each(?) old LEFT JOIN evo_mvp_swarms s
        ON s.swarm_id=json_extract(old.value,'$[0]') AND s.revision=json_extract(old.value,'$[1]')
        AND s.updated_at=json_extract(old.value,'$[2]') AND s.label=json_extract(old.value,'$[3]')
        AND s.active=1 AND s.automatic=json_extract(old.value,'$[5]')
        WHERE s.swarm_id IS NULL OR json_extract(old.value,'$[4]') IS NOT
          (SELECT json_group_array(agent_id) FROM (SELECT agent_id FROM evo_mvp_swarm_members
            WHERE swarm_id=s.swarm_id AND revision=s.revision ORDER BY agent_id)))
      AND NOT EXISTS (SELECT 1 FROM json_each(?) ids LEFT JOIN evo_mvp_agents a
        ON a.agent_id=ids.value AND a.revoked_at IS NULL AND a.enrolled_at<=? AND a.expires_at>${CLOCK}
        WHERE a.agent_id IS NULL)
      RETURNING observed_at`,observed_at,degraded?consumed_seq:hi,fence,previous_at,consumed_seq,
        ...(complete?[complete.run_id,observed_at,hi]:[]),
         ...(registry?[registry.run_id,registry.epoch,registry.rows_seen]:[cutoff,currentRows.length]),
         JSON.stringify(old),JSON.stringify(alive),observed_at)];
    const gate=[fence,observed_at];
    if(retires.length) statements.push(stmt(`WITH changes AS (
      SELECT json_extract(value,'$.swarm_id') AS id,json_extract(value,'$.revision') AS rev FROM json_each(?)
    ) UPDATE evo_mvp_swarms AS s SET active=0,revision=(SELECT rev FROM changes WHERE id=s.swarm_id),updated_at=?
      WHERE s.swarm_id IN (SELECT id FROM changes) AND ${CLAIMED}`,JSON.stringify(retires),observed_at,...gate));
    if(updates.length) statements.push(stmt(`WITH changes AS (
      SELECT json_extract(value,'$.swarm_id') AS id,json_extract(value,'$.revision') AS rev,
        json_extract(value,'$.label') AS label FROM json_each(?)
    ) UPDATE evo_mvp_swarms AS s SET label=(SELECT label FROM changes WHERE id=s.swarm_id),
      revision=(SELECT rev FROM changes WHERE id=s.swarm_id),updated_at=?,automatic=1
      WHERE s.swarm_id IN (SELECT id FROM changes) AND ${CLAIMED}`,JSON.stringify(updates),observed_at,...gate));
    if(creates.length) statements.push(stmt(`INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active,automatic)
      SELECT json_extract(value,'$.swarm_id'),1,json_extract(value,'$.label'),?,1,1
      FROM json_each(?) WHERE ${CLAIMED}`,observed_at,JSON.stringify(creates),...gate));
    const append=[...creates,...updates.filter(c=>c.changed)];
    if(append.length) statements.push(stmt(`INSERT INTO evo_mvp_swarm_members(swarm_id,revision,agent_id)
      SELECT json_extract(c.value,'$.swarm_id'),json_extract(c.value,'$.revision'),m.value
      FROM json_each(?) c CROSS JOIN json_each(c.value,'$.agent_ids') m WHERE ${CLAIMED}`,JSON.stringify(append),...gate));
    const [[receipt]]=await getBatch(db,statements);
    published=receipt?.observed_at===observed_at;
    if (published&&degraded) observationWarning('swarm_observation_partial','incomplete_snapshot',degraded);
    return published;
  } finally {
    // A lost or expired claim cannot clear anyone else's lease.
    if(!published) {
      try { await getBatch(db,[stmt('UPDATE evo_mvp_swarm_ticks SET lease_until=0 WHERE singleton=1 AND fence=? AND lease_until<>0',fence)]); } catch {}
    }
  }
}

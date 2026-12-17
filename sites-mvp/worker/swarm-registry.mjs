// Trusted detector output only. Not a request handler, MCP tool or classifier.
// A detector identifies continuity with the previous {swarm_id, revision}.
// A new observation omits both. A split/merge can retire old identities and
// create new ones. Only the public display label belongs in the summary.
const SWARM_RETURN = ' RETURNING swarm_id,revision,label,updated_at,active';
const SWARM_CURRENT = ' WHERE swarm_id=? AND revision=? AND active=1 AND updated_at<?';
const SWARM_NOW = "(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";

export async function applySwarmDetection(db, observation) {
  const {swarm_id,revision,observed_at,label,agent_ids,active=true} = observation;
  const creating = swarm_id === undefined && revision === undefined;
  if (!Number.isSafeInteger(observed_at) || observed_at < 0 || observed_at > Date.now()+60_000 ||
      typeof active !== 'boolean' || (!creating && (typeof swarm_id !== 'string' ||
      !/^[0-9a-f]{32}$/.test(swarm_id) || !Number.isSafeInteger(revision) ||
      revision < 1 || revision >= Number.MAX_SAFE_INTEGER))) {
    throw new TypeError('invalid_swarm_observation');
  }
  const guard = [swarm_id, revision, observed_at];
  if (!active) {
    if (creating || label !== undefined || agent_ids !== undefined) throw new TypeError('invalid_swarm_retirement');
    return commitDetection(db, [db.prepare(
      'UPDATE evo_mvp_swarms SET active=0,revision=revision+1,updated_at=?' + SWARM_CURRENT + SWARM_RETURN
    ).bind(observed_at, ...guard)]);
  }

  if (typeof label !== 'string' || !label.trim() || [...label].length > 80 ||
      /[\u0000-\u001f\u007f]/u.test(label) || !Array.isArray(agent_ids) ||
      agent_ids.length < 2 || new Set(agent_ids).size !== agent_ids.length ||
      !agent_ids.every(id => typeof id === 'string' && id.length === 42)) {
    throw new TypeError('invalid_swarm_observation');
  }
  const id = creating ? crypto.randomUUID().replaceAll('-', '') : swarm_id;
  const title = label.trim();
  // One parameter carries the complete revision. No replicated placeholders or partial insertion.
  const incoming = 'WITH incoming(agent_id) AS (SELECT value FROM json_each(?)) ';
  const rosterJson=JSON.stringify(agent_ids);
  // Validate inside the same write as the revision check. Do not silently
  // filter out invalid or revoked members and publish a smaller group.
  const eligible = `(SELECT count(*) FROM incoming i JOIN evo_mvp_agents a ON a.agent_id=i.agent_id
    WHERE a.revoked_at IS NULL AND a.enrolled_at<=? AND a.expires_at>${SWARM_NOW})=?`;
  const checks = [observed_at, agent_ids.length];
  const change = creating
    ? db.prepare(incoming + `INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active)
        SELECT ?,1,?,?,1 WHERE ` + eligible + SWARM_RETURN)
      .bind(rosterJson, id, title, observed_at, ...checks)
    : db.prepare(incoming + `, previous AS (
        SELECT agent_id FROM evo_mvp_swarm_members WHERE swarm_id=? AND revision=?
      ) UPDATE evo_mvp_swarms SET
        revision=CASE WHEN label=? AND (SELECT count(*) FROM previous)=?
          AND NOT EXISTS (SELECT agent_id FROM previous EXCEPT SELECT agent_id FROM incoming)
          THEN revision ELSE revision+1 END,
        label=?,updated_at=?` + SWARM_CURRENT + ' AND ' + eligible + SWARM_RETURN)
      .bind(rosterJson, id, revision, title, agent_ids.length, title, observed_at, ...guard, ...checks);

  // A successful change publishes all recipients in the same D1 transaction.
  // A refresh keeps its old revision. A losing writer can never append to an
  // already published revision, even if its timestamp matches the winner.
  const append = db.prepare(incoming + `INSERT INTO evo_mvp_swarm_members(swarm_id,revision,agent_id)
    SELECT s.swarm_id,s.revision,i.agent_id FROM evo_mvp_swarms s CROSS JOIN incoming i
    WHERE s.swarm_id=? AND s.revision=? AND s.updated_at=? AND s.active=1
      AND NOT EXISTS (SELECT 1 FROM evo_mvp_swarm_members m
        WHERE m.swarm_id=s.swarm_id AND m.revision=s.revision)`)
    .bind(rosterJson, id, creating ? 1 : revision+1, observed_at);
  return commitDetection(db, [change,append]);
}

async function commitDetection(db, statements) {
  const result = await db.batch(statements);
  if (result.length !== statements.length || result.some(part => !part.success)) {
    throw new Error('swarm_registry_unavailable');
  }
  const row = result[0].results[0];
  if (!row) throw new Error('stale_or_ineligible_swarm');
  return row;
}

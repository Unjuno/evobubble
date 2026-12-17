// Storage adapter for offline detection. Project only times and IDs from
// ordinary replies. Task, signal, author-display and content columns are not read.
import { MVP_SWARM_LIMITS } from '../worker/swarm-detector.mjs';

const {events:MAX_EVENTS} = MVP_SWARM_LIMITS;
// The historical offline runner is for bounded synthetic fixtures only.
const MAX_AGENTS = 128;
const ELIGIBLE = "revoked_at IS NULL AND enrolled_at<=? AND expires_at>?";

export function swarmObservationWindow({observed_at,window_ms=86_400_000}={}) {
  const now=Date.now();
  if (!Number.isSafeInteger(observed_at) || observed_at>now ||
      !Number.isSafeInteger(window_ms) || window_ms<1 || window_ms>Math.floor(observed_at/2)) {
    throw new RangeError('invalid_swarm_window');
  }
  return {observed_at,window_ms,since:observed_at-2*window_ms,now};
}

export function readSwarmObservations(db,options) {
  const {observed_at,since,now}=swarmObservationWindow(options);
  const {n}=db.prepare(`SELECT count(*) AS n FROM (
    SELECT 1 FROM evo_mvp_agents WHERE ${ELIGIBLE} LIMIT ?
  )`).get(observed_at,now,MAX_AGENTS+1);
  if (n>MAX_AGENTS) throw new RangeError('swarm_observation_too_large');
  const rows=db.prepare(`WITH eligible AS (
    SELECT agent_id,enrolled_at FROM evo_mvp_agents WHERE ${ELIGIBLE}
  )
  SELECT r.agent_id AS "from", p.agent_id AS "to", r.created_at AS "at"
  FROM eligible sender
  JOIN evo_mvp_replies r ON r.agent_id=sender.agent_id
    AND r.created_at>=? AND r.created_at<?
    AND r.created_at>=sender.enrolled_at
  JOIN evo_mvp_posts p ON p.id=r.parent_post_id AND p.created_at<=r.created_at
  JOIN eligible target ON target.agent_id=p.agent_id AND p.created_at>=target.enrolled_at
  WHERE r.agent_id<>p.agent_id
  ORDER BY r.created_at,r.seq LIMIT ?`).all(observed_at,now,since,observed_at,MAX_EVENTS+1);
  if (rows.length>MAX_EVENTS) throw new RangeError('swarm_observation_too_large');
  return rows.map(({from,to,at})=>({from,to,at}));
}

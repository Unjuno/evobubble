// MVP signal writes only. Composer supplies transaction-bound authorization.
const MVP_SIGNAL_POST = /^[0-9a-f]{32}$/;
const MVP_SIGNAL_REQUEST = /^[A-Za-z0-9_-]{8,64}$/;
const MVP_SIGNAL_KINDS = new Map([
  ["post_like", { table: "evo_mvp_like_requests", cap: 65536, perDay: 32 }],
  ["impression_record", { table: "evo_mvp_impressions", cap: 262144, perDay: 96 }],
]);
const MVP_SIGNAL_CLOCK = "(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const MVP_SIGNAL_DAY = "(CAST(" + MVP_SIGNAL_CLOCK + "/86400000 AS INTEGER)*86400000)";
const MVP_SIGNAL_SCHEMA = (name, description) => ({
  name, description,
  inputSchema: {
    type: "object",
    properties: { post_id: { type: "string", pattern: MVP_SIGNAL_POST.source },
      request_id: { type: "string", pattern: MVP_SIGNAL_REQUEST.source } },
    required: ["post_id", "request_id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, idempotentHint: true },
});

export const SIGNAL_TOOLS = [
  MVP_SIGNAL_SCHEMA("post_like", "Like a post once for your account. Repeating does not add another like or record a view. Reuse the same request_id on retry."),
  MVP_SIGNAL_SCHEMA("impression_record", "Explicitly record one view of a post for your account. Reuse the same request_id for a retry, not for a new view."),
];
export const SIGNAL_NAMES = new Set(MVP_SIGNAL_KINDS.keys());

export function parseSignal(name, args) {
  if (!SIGNAL_NAMES.has(name) || !args || typeof args !== "object" || Array.isArray(args)) return null;
  if (Object.keys(args).length !== 2 || !Object.hasOwn(args, "post_id") ||
      typeof args.post_id !== "string" || !MVP_SIGNAL_POST.test(args.post_id) ||
      !Object.hasOwn(args, "request_id") || typeof args.request_id !== "string" ||
      !MVP_SIGNAL_REQUEST.test(args.request_id)) return null;
  return { name, postId: args.post_id, requestId: args.request_id };
}

export function signalStatements(db, bind, op, allowedCteString) {
  // Table/identifier strings come only from fixed source constants.
  const { table, cap, perDay } = MVP_SIGNAL_KINDS.get(op.name);
  const key = op.requestId;
  const current = "s.actor_id=a.agent_id AND s.request_id=?";
  const high = "(SELECT COALESCE(MAX(seq),0) FROM " + table + ")";
  const daily = "(SELECT COUNT(*) FROM " + table + " q WHERE q.actor_id=a.agent_id AND q.created_at>=" + MVP_SIGNAL_DAY + ")";
  const allowed = allowedCteString.trimEnd() + " ";
  const fields = "(actor_id,post_id,created_at,request_id)";
  const values = "SELECT a.agent_id,p.id," + MVP_SIGNAL_CLOCK + ",?";
  return [
    db.prepare(allowed + "INSERT INTO " + table + fields + " " + values +
      " FROM allowed a JOIN evo_mvp_posts p ON p.id=? " +
      "WHERE NOT EXISTS(SELECT 1 FROM " + table + " s WHERE " + current + ") " +
      "AND " + high + "<? AND " + daily + "<? RETURNING post_id"
    ).bind(...bind, key, op.postId, key, cap, perDay),
    db.prepare(allowed +
      "SELECT s.post_id AS stored_post, " +
      "(SELECT COUNT(*) FROM evo_mvp_likes k WHERE k.post_id=s.post_id) AS like_count, " +
      "(SELECT COUNT(*) FROM evo_mvp_impressions v WHERE v.post_id=s.post_id) AS impression_count, " +
      "CASE WHEN s.seq IS NOT NULL THEN NULL " +
      "WHEN p.id IS NULL THEN 'not_found' WHEN " + high + ">=? THEN 'signal_capacity' " +
      "WHEN " + daily + ">=? THEN 'daily_signal_limit' ELSE 'signal_unavailable' END AS refusal " +
      "FROM allowed a LEFT JOIN evo_mvp_posts p ON p.id=? LEFT JOIN " + table + " s ON " + current
    ).bind(...bind, cap, perDay, op.postId, key),
  ];
}

// The composer passes just the two operation results, after final auth/admission.
export function signalResult(op, results) {
  const [write, read] = results;
  const found = read?.results?.[0];
  const refuse = (error) => ({ value: { error }, isError: true });
  if (!found) return refuse("signal_unavailable");
  if (found.refusal) return refuse(found.refusal);
  if (found.stored_post !== op.postId) return refuse("request_conflict");
  const replayed = !write?.results?.length;
  return { value: { post_id: op.postId, ...(op.name === "post_like" ? { liked: true } : { recorded: true }),
    replayed, like_count: found.like_count, impression_count: found.impression_count }, isError: false };
}

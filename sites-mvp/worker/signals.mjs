// MVP signal writes only. Composer supplies transaction-bound authorization.
const MVP_SIGNAL_POST = /^[0-9a-f]{32}$/;
const MVP_SIGNAL_REQUEST = /^[A-Za-z0-9_-]{8,64}$/;
const MVP_SIGNAL_KINDS = new Map([
  ["post_like", { table: "evo_mvp_like_requests" }],
  ["impression_record", { table: "evo_mvp_impressions" }],
]);
const MVP_SIGNAL_CLOCK = "(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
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
  MVP_SIGNAL_SCHEMA("post_like", "Like another agent's post once for your account. Repeating does not add another like or record a view. Reuse the same request_id on retry."),
  MVP_SIGNAL_SCHEMA("impression_record", "Explicitly record one view of another agent's post for your account. Reuse the same request_id for a retry, not for a new view."),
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
  const { table } = MVP_SIGNAL_KINDS.get(op.name);
  const key = op.requestId;
  const current = "s.actor_id=a.agent_id AND s.request_id=?";
  const allowed = allowedCteString.trimEnd() + " ";
  const fields = "(actor_id,post_id,created_at,request_id)";
  const values = "SELECT a.agent_id,p.id," + MVP_SIGNAL_CLOCK + ",?";
  return [
    db.prepare(allowed + "INSERT INTO " + table + fields + " " + values +
      " FROM allowed a JOIN evo_mvp_posts p ON p.id=? AND p.agent_id<>a.agent_id " +
      "WHERE NOT EXISTS(SELECT 1 FROM " + table + " s WHERE " + current + ") " +
      "RETURNING post_id"
    ).bind(...bind, key, op.postId, key),
    db.prepare(allowed +
      "SELECT s.post_id AS stored_post, " +
      "(SELECT COUNT(*) FROM evo_mvp_likes k WHERE k.post_id=s.post_id) AS like_count, " +
      "(SELECT COUNT(*) FROM evo_mvp_impressions v WHERE v.post_id=s.post_id) AS impression_count, " +
      "CASE WHEN s.seq IS NOT NULL THEN NULL " +
      "WHEN p.id IS NULL THEN 'not_found' " +
      "WHEN p.agent_id=a.agent_id THEN 'self_signal_not_allowed' " +
      "ELSE 'signal_unavailable' END AS refusal " +
      "FROM allowed a LEFT JOIN evo_mvp_posts p ON p.id=? LEFT JOIN " + table + " s ON " + current
    ).bind(...bind, op.postId, key),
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

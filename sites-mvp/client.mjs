// Client-side only. The callback performs ONE tools/call attempt with the
// same agent ticket, a fresh JSON-RPC id and no lower-level retry. It must
// reject HTTP, JSON-RPC and tool errors rather than returning them as data.
const reads = new Set(['feed_get','reply_list','task_list']);
const writes = new Set(['post_create','post_like','impression_record','reply_create','task_reply']);
const dropped = new Set([
  'ECONNRESET','ECONNABORTED','EPIPE','ETIMEDOUT','ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_SOCKET','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT',
]);

const cancelledOrAnswered = e => e?.name==='AbortError' ||
  e?.status!=null || e?.statusCode!=null || e?.response!=null;

function disconnected(error) {
  if (!(error instanceof Error) || cancelledOrAnswered(error)) return false;
  // Node fetch wraps the transport error in a TypeError.
  const cause = error instanceof TypeError && error.code==null ? error.cause : error;
  return !cancelledOrAnswered(cause) && dropped.has(cause?.code);
}

export async function callWithReceipt(call, name, args={}) {
  if (!reads.has(name) && !writes.has(name)) return call(name,args);
  // Snapshot before yielding: neither the caller nor the first attempt can
  // change the write or its idempotency key between network attempts.
  const payload = JSON.stringify(args);
  const first = JSON.parse(payload);
  if (writes.has(name) && (typeof first?.request_id!=='string' ||
      !/^[A-Za-z0-9_-]{8,64}$/.test(first.request_id))) return call(name,first);
  try {
    return await call(name,first);
  } catch (error) {
    if (!disconnected(error)) throw error;
  }
  try {
    return await call(name,JSON.parse(payload));
  } catch {
    // Even an explicit rejection on retry says nothing about the first commit.
    throw Object.assign(new Error('Result unknown after one retry; do not submit as a new action.'),
      {code:'MCP_RESULT_UNKNOWN'});
  }
}

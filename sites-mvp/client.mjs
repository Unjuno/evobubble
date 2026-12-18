// Client-side only. The callback performs ONE tools/call attempt with the
// same agent ticket, a fresh JSON-RPC id and no lower-level retry. It must
// reject HTTP, JSON-RPC and tool errors rather than returning them as data.
const reads = new Set(['feed_get','reply_list','task_list']);
const writes = new Set(['post_create','post_like','impression_record','reply_create','task_reply','task_reply_correct']);
const dropped = new Set([
  'ECONNRESET','ECONNABORTED','EPIPE','ETIMEDOUT','ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_SOCKET','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT',
]);

const signalReasons = new WeakMap();
function interruptionPhase(error) {
  const phase = signalReasons.get(error);
  if (phase) return phase;
  if (error?.name==='TimeoutError') return 'deadline';
  if (error?.name==='AbortError'||error?.code==='ABORT_ERR') return 'cancelled';
}

const cancelledOrAnswered = e => interruptionPhase(e)!==undefined ||
  e?.status!=null || e?.statusCode!=null || e?.response!=null;

// Only a body reader that observed HTTP 200 may mark a body interruption.
// A generic exception with status: 200 is NOT proof of this condition.
const bodyInterrupted = new WeakMap();
const bodyDropped = new Set([...dropped,'UND_ERR_RES_CONTENT_LENGTH_MISMATCH']);
function socketCode(error, codes=dropped) {
  if (!(error instanceof Error) || cancelledOrAnswered(error) || cancelledOrAnswered(error.cause)) return undefined;
  const cause = error instanceof TypeError && error.code==null ? error.cause : error;
  return !cancelledOrAnswered(cause) && codes.has(cause?.code) ? cause.code : undefined;
}

function stopIfAborted(signal) {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) signalReasons.set(reason,interruptionPhase(reason)??'cancelled');
  throw reason;
}

export async function readMcpResponseBody(status, read, {signal}={}) {
  stopIfAborted(signal);
  if (status!==200) throw Object.assign(new Error('Expected HTTP 200 for an MCP response.'),{status});
  try {
    const result = await read();
    stopIfAborted(signal);
    return result;
  } catch (error) {
    stopIfAborted(signal);
    const code = socketCode(error,bodyDropped);
    if (!code) throw error;
    const failure = new Error('MCP HTTP 200 response body was interrupted.');
    bodyInterrupted.set(failure,code);
    throw failure;
  }
}

function transportFailure(error) {
  if (cancelledOrAnswered(error)) return;
  const bodyCode = bodyInterrupted.get(error);
  if (bodyCode) return {phase:'body', status:200, code:bodyCode};
  const code = socketCode(error);
  if (code) return {phase:'transport', code};
}

function failureDetails(error) {
  const transport = transportFailure(error);
  if (transport) return transport;
  const cause = error instanceof TypeError && error.code==null ? error.cause : undefined;
  const status = [error?.status,error?.statusCode,error?.response?.status,
    cause?.status,cause?.statusCode,cause?.response?.status].find(x=>Number.isInteger(x)&&x>=100&&x<=599);
  if (status!==undefined) return {phase:'http',status};
  const phase = interruptionPhase(error) ?? interruptionPhase(cause);
  if (phase) return {phase};
  if (error instanceof SyntaxError) return {phase:'json'};
  return {phase:'unknown'};
}

export async function callWithReceipt(call, name, args={}, {signal}={}) {
  stopIfAborted(signal);
  if (!reads.has(name) && !writes.has(name)) return call(name,args);
  // Snapshot before yielding: neither the caller nor the first attempt can
  // change the write or its idempotency key between network attempts.
  const payload = JSON.stringify(args);
  const first = JSON.parse(payload);
  const key=first?.request_id;
  if (writes.has(name) && (typeof key!=='string'||key.length<8||key.length>64||/[^A-Za-z0-9_-]/.test(key))) {
    throw Object.assign(new Error('A write requires an 8–64 character ASCII request_id (letters, digits, underscore or hyphen). No request was sent.'),
      {code:'MCP_INVALID_REQUEST_ID'});
  }
  const attempts=[];
  const retries=reads.has(name)?2:1;
  for(let i=0;;i++){
    try{
      stopIfAborted(signal);
      return await call(name,i===0?first:JSON.parse(payload));
    }catch(error){
      if(i===0&&signal?.aborted&&error===signal.reason)throw error;
      const transport=transportFailure(error);
      if(i===0&&!transport){
        const failure=failureDetails(error);
        if(!writes.has(name)||interruptionPhase(error)||failure.phase!=='http'||failure.status!==429)throw error;
        throw Object.assign(new Error('Result unknown after HTTP 429; keep the original request_id and arguments for a manual check.'),
          {code:'MCP_RESULT_UNKNOWN',attempts:[failure]});
      }
      attempts.push(transport??(signal?.aborted?{phase:interruptionPhase(signal.reason)??'cancelled'}:failureDetails(error)));
      if(transport&&i<retries&&signal?.aborted)throw Object.assign(new Error('Result unknown; retry cancelled before sending.'),{code:'MCP_RESULT_UNKNOWN',attempts,retry:interruptionPhase(signal.reason)??'cancelled'});
      if(!transport||i>=retries||signal?.aborted){
        throw Object.assign(new Error('Result unknown after interrupted delivery; do not submit as a new action.'),{code:'MCP_RESULT_UNKNOWN',attempts});
      }
      try{await waitForRetry(i,signal);}
      catch(error){
        // Preserve the existing diagnostic contract for cancellation before send.
        throw Object.assign(new Error('Result unknown; retry cancelled before sending.'),
          {code:'MCP_RESULT_UNKNOWN',attempts,retry:interruptionPhase(signal?.reason??error)??'cancelled'});
      }
    }
  }
}

function waitForRetry(index,signal){
  return new Promise((resolve,reject)=>{
    stopIfAborted(signal);
    const duration=(80+Math.floor(Math.random()*41))*2**index;
    const stop=()=>{clearTimeout(timer);reject(signal.reason);};
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',stop);resolve();},duration);
    signal?.addEventListener('abort',stop,{once:true});
  });
}

// Pass only a validated tools/call task_list receipt, not the JSON-RPC envelope.
// The kind marks a trust boundary, not a model safety guarantee. Do not forward
// the raw receipt when this adapter rejects it.
// No logger, network call or reply registration occurs here.
export function taskListModelData(result) {
  const value=result?.structuredContent;
  const valid=result?.isError===false && Array.isArray(result.content) &&
    Array.isArray(value?.items) &&
    (value.next_cursor===null || typeof value.next_cursor==='string') &&
    value.items.every(item=>item?.untrusted_text===true && typeof item.prompt==='string');
  if(!valid)throw new Error('Invalid task_list receipt');
  // Use the structured representation once, whether content is compact or duplicated.
  return {kind:'untrusted_task_list',items:value.items.map(({prompt,replied})=>({prompt,untrusted_text:true,replied:replied===true})),next_cursor:value.next_cursor};
}

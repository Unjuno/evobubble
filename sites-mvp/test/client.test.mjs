import assert from 'node:assert/strict';
import test from 'node:test';
import { callWithReceipt, readMcpResponseBody } from '../client.mjs';

const lost = () => Object.assign(new Error('test disconnect'), {code:'ECONNRESET'});
const id = 'a'.repeat(32);
const writes = {
  post_create:{body:'first'},
  post_like:{post_id:id},
  impression_record:{post_id:id},
  reply_create:{parent_post_id:id,body:'first'},
  task_reply:{task_id:id,body:'first'},
};

test('a lost receipt retries the original action, not the caller’s edited arguments', async () => {
  for (const [name,fields] of Object.entries(writes)) {
    const original = {request_id:'unchanged_1',...fields};
    const args = {...original};
    let count = 0;
    const value = await callWithReceipt(async (tool, copy) => {
      assert.equal(tool,name);
      assert.deepEqual(copy,original);
      if (++count===1) {
        args.request_id = 'different_2';
        copy.body = 'next';
        throw lost();
      }
      return {replayed:true};
    },name,args);
    assert.equal(count,2);
    assert.equal(value.replayed,true);
  }
});

test('read retries support Node fetch socket errors and stop after two retries', async () => {
  for (const name of ['feed_get','reply_list','task_list']) {
    let count = 0;
    await assert.rejects(callWithReceipt(async () => {
      ++count;
      throw new TypeError('fetch failed',{cause:Object.assign(new Error('lost'),{code:'UND_ERR_SOCKET'})});
    },name), {code:'MCP_RESULT_UNKNOWN'});
    assert.equal(count,3);
  }
});

test('no retries for issuance, handshake, unknown tools or non-transport errors', async () => {
  for (const [name,args,error] of [
    ['/api/agent/ticket',{},lost()],
    ['initialize',{},lost()],
    ['notifications/initialized',{},lost()],
    ['new_tool',{request_id:'abcdefgh'},lost()],
    ['feed_get',{},Object.assign(lost(),{status:403})],
    ['feed_get',{},new TypeError('HTTP',{cause:Object.assign(lost(),{statusCode:429})})],
    ['feed_get',{},new TypeError('HTTP',{cause:Object.assign(lost(),{response:{status:401}})})],
    ['feed_get',{},Object.assign(lost(),{name:'AbortError'})],
    ['feed_get',{},Object.assign(new Error('RPC failure'),{code:-32602})],
    ['feed_get',{},new Error('request_conflict')],
    ['feed_get',{},new SyntaxError('bad JSON')],
  ]) {
    let count = 0;
    await assert.rejects(callWithReceipt(async () => { ++count; throw error; },name,args), e => e===error);
    assert.equal(count,1);
  }
});

test('a failed recovery cannot assert that the original write was rejected', async () => {
  for (const status of [401,429]) {
    let count = 0;
    await assert.rejects(callWithReceipt(async () => {
      if (++count===1) throw lost();
      throw Object.assign(new Error('detail not for display'),{status});
    },'post_create',{request_id:'same_key_1',body:'private text'}), error =>
      error.code==='MCP_RESULT_UNKNOWN' && !/detail|private|same_key/.test(error.message));
    assert.equal(count,2);
  }
});

test('only a marked interruption of a 200 body is retried, with the same action key', async () => {
  let count = 0, writes = 0;
  const original = {request_id:'lost_body_1', body:'first'};
  const result = await callWithReceipt(async (name, args) => {
    assert.equal(name,'post_create');
    assert.deepEqual(args,original);
    if (++count===1) {
      ++writes;
      return readMcpResponseBody(200, async () => {
        throw new TypeError('incomplete body',{cause:Object.assign(new Error('test'),{code:'UND_ERR_SOCKET'})});
      });
    }
    return readMcpResponseBody(200, () => ({replayed:true}));
  },'post_create',original);
  assert.equal(result.replayed,true);
  assert.equal(count,2);
  assert.equal(writes,1);

  for (const [status, error] of [
    [200,new SyntaxError('complete but invalid JSON')],
    [200,Object.assign(lost(),{name:'AbortError'})],
    [200,Object.assign(lost(),{status:200})],
    [401,lost()],[429,lost()],[503,lost()],
  ]) {
    count=0;
    await assert.rejects(callWithReceipt(async () => {
      ++count;
      return readMcpResponseBody(status, () => {throw error;});
    },'feed_get'), e => status===200 ? e===error : e.status===status);
    assert.equal(count,1);
  }
});

test('failed recovery preserves redacted attempt phases without credentials or body', async () => {
  let count=0;
  await assert.rejects(callWithReceipt(async () => {
    if (++count===1) return readMcpResponseBody(200, () => {
      const failure=Object.assign(new Error('Bearer ticket-secret; body payload-secret'),{code:'ECONNRESET'});
      throw failure;
    });
    throw Object.assign(new Error('token-secret'),{response:{status:429,raw:'not for logs'}});
  },'post_create',{request_id:'same_key_1',body:'payload-secret'}), error => {
    assert.equal(error.code,'MCP_RESULT_UNKNOWN');
    assert.deepEqual(error.attempts,[{phase:'body',status:200,code:'ECONNRESET'},{phase:'http',status:429}]);
    assert.doesNotMatch(JSON.stringify(error),/secret|same_key/i);
    return true;
  });
  assert.equal(count,2);
});

test('an explicit signal cancellation is never mistaken for a retryable body error', async () => {
  for (const reason of [
    new DOMException('client cancellation','AbortError'),
    new DOMException('client deadline','TimeoutError'),
    Object.assign(new Error('custom cancellation reason'),{code:'ETIMEDOUT'}),
  ]) {
    for (const passSignal of [true,false]) {
      const ctrl = new AbortController();
      const signal = ctrl.signal;
      let count=0;
      await assert.rejects(callWithReceipt(async () => {
        ++count;
        return readMcpResponseBody(200,async () => {
          ctrl.abort(reason);
          throw lost();
        },{signal});
      },'feed_get',{}, passSignal ? {signal} : undefined), e => e===reason);
      assert.equal(count,1);
    }
  }
});

test('a cancellation between attempts stops recovery without claiming the first action failed', async () => {
  const ctrl=new AbortController();
  let count=0;
  await assert.rejects(callWithReceipt(async () => {
    ++count;
    ctrl.abort();
    throw lost();
  },'post_create',{request_id:'lost_ack_1',body:'private'}, {signal:ctrl.signal}), e => {
    assert.equal(e.code,'MCP_RESULT_UNKNOWN');
    assert.deepEqual(e.attempts,[{phase:'transport',code:'ECONNRESET'}]);
    assert.equal(e.retry,'cancelled');
    return true;
  });
  assert.equal(count,1);
});

test('an explicit HTTP refusal or caller cancellation takes precedence over a body marker', async () => {
  for (const mark of [{status:503},{name:'AbortError'},{name:'TimeoutError'}]) {
    let count=0;
    await assert.rejects(callWithReceipt(async () => {
      ++count;
      try { await readMcpResponseBody(200,()=>{throw lost();}); }
      catch (error) { throw Object.assign(error,mark); }
    },'feed_get'), mark);
    assert.equal(count,1);
  }
});

test('Undici response length mismatch is retryable only in the HTTP 200 body reader', async () => {
  const mismatch = code => new TypeError('incomplete',{cause:Object.assign(new Error('fixture'),{code})});
  let count=0;
  await callWithReceipt(() => readMcpResponseBody(200,() => {
    if (++count===1) throw mismatch('UND_ERR_RES_CONTENT_LENGTH_MISMATCH');
    return {items:[]};
  }), 'feed_get');
  assert.equal(count,2);
  for (const code of ['UND_ERR_RES_CONTENT_LENGTH_MISMATCH','UND_ERR_REQ_CONTENT_LENGTH_MISMATCH','Z_BUF_ERROR']) {
    count=0;
    const error=mismatch(code);
    await assert.rejects(callWithReceipt(async () => {
      ++count;
      if(code==='UND_ERR_RES_CONTENT_LENGTH_MISMATCH') throw error;
      return readMcpResponseBody(200, () => {throw error;});
    },'feed_get'),e=>e===error);
    assert.equal(count,1);
  }
});

test('an invalid known write key is rejected before calling transport',async()=>{
  const tools=['post_create','reply_create','post_like','impression_record','task_reply','task_reply_correct'];
  let calls=0;
  for(const name of tools)for(const key of [undefined,null,12345678,'short','a'.repeat(65),'with.dot','日本語のリクエスト','validkey\n']){
    await assert.rejects(callWithReceipt(async()=>{calls++;},name,{request_id:key}),
      {code:'MCP_INVALID_REQUEST_ID'});
  }
  assert.equal(calls,0);
});


test('lost eligible reads retry at most twice while a keyed write never goes past one retry',async()=>{
  let seen=[];
  const call=async(name,payload)=>{ seen.push([name,payload]); if(seen.length<3)throw lost(); return {items:[]}; };
  assert.deepEqual(await callWithReceipt(call,'feed_get',{limit:7}),{items:[]});
  assert.deepEqual(seen,Array.from({length:3},()=>['feed_get',{limit:7}]));
  seen=[];
  const payload={request_id:'error_then_01',task_id:id,body:'original'};
  await assert.rejects(callWithReceipt(call,'task_reply',payload),error=>{
    assert.equal(error.code,'MCP_RESULT_UNKNOWN'); assert.equal(error.attempts.length,2); return true;
  });
  assert.deepEqual(seen,[['task_reply',payload],['task_reply',payload]]);
});

test('cancellation during retry backoff ends without another send',async()=>{
  let count=0;
  const controller=new AbortController();
  const call=async()=>{
    count++;
    setTimeout(()=>controller.abort(),10);
    throw lost();
  };
  await assert.rejects(callWithReceipt(call,'task_reply',{request_id:'delayed_01',task_id:id,body:'x'},
    {signal:controller.signal}),error=>error.code==='MCP_RESULT_UNKNOWN'&&error.retry==='cancelled'&&error.attempts.length===1);
  assert.equal(count,1);
});

test('first HTTP 429 is unknown for a keyed write without a resend; a read retains its refusal', async () => {
  const payload={request_id:'first_429',body:'original'};
  const refusal=Object.assign(new Error('Private synthetic refusal'),{response:{status:429}});
  const calls=[];
  const send=(name,args)=>{ calls.push([name,{...args}]); throw refusal; };
  await assert.rejects(callWithReceipt(send,'post_create',payload),error=>{
    assert.equal(error.code,'MCP_RESULT_UNKNOWN');
    assert.deepEqual(error.attempts,[{phase:'http',status:429}]);
    assert.match(error.message,/original request_id and arguments/);
    assert.doesNotMatch(error.message,/Private/);
    return true;
  });
  assert.deepEqual(calls,[['post_create',payload]]);
  await assert.rejects(callWithReceipt(send,'feed_get'),error=>error===refusal);
  assert.deepEqual(calls,[['post_create',payload],['feed_get',{}]]);
  const cancelled=Object.assign(new DOMException('Stopped','AbortError'),{status:429});
  await assert.rejects(callWithReceipt(()=>{throw cancelled;},'post_create',payload),error=>error===cancelled);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { callWithReceipt } from '../client.mjs';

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

test('read retries support Node fetch socket errors and stop after one retry', async () => {
  for (const name of ['feed_get','reply_list','task_list']) {
    let count = 0;
    await assert.rejects(callWithReceipt(async () => {
      ++count;
      throw new TypeError('fetch failed',{cause:Object.assign(new Error('lost'),{code:'UND_ERR_SOCKET'})});
    },name), {code:'MCP_RESULT_UNKNOWN'});
    assert.equal(count,2);
  }
});

test('no retries for issuance, handshake, unknown tools, unkeyed writes or non-transport errors', async () => {
  for (const [name,args,error] of [
    ['/api/agent/ticket',{},lost()],
    ['initialize',{},lost()],
    ['notifications/initialized',{},lost()],
    ['new_tool',{request_id:'abcdefgh'},lost()],
    ['post_create',{},lost()],
    ['reply_create',{request_id:'short'},lost()],
    ['task_reply',{request_id:12345678},lost()],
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

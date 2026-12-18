import test from 'node:test';
import assert from 'node:assert/strict';
import {retentionPressure} from '../retention-pressure.mjs';
const policy={enabled:true,resumeBytes:300,conserveBytes:200,pauseBytes:100,maxAgeMs:50,cleanupPages:3};
const sample=(sizeAfter, extra={})=>({sizeAfter,at:980,...extra});
const run=extra=>retentionPressure({quotaBytes:1000,now:1000,policy,...extra});
test('attempt bounded recovery before pausing; use hysteresis for recovery',()=>{
  assert.deepEqual(run({sample:sample(901)}),{mode:'conserve',evidence:'measured',cleanupPages:3,allowNew:true});
  assert.equal(run({previous:'conserve',sample:sample(901,{cleanupExhausted:true})}).allowNew,false);
  assert.equal(run({previous:'paused',sample:sample(750)}).allowNew,false);
  assert.equal(run({previous:'paused',sample:sample(700)}).allowNew,true);
});
test('unknown quota, stale or invalid samples cannot trigger or lift a pause',()=>{
  for(const input of [{quotaBytes:null,sample:sample(999)}, {sample:sample(999,{at:949})},
     {sample:sample(999,{at:1001})}, {sample:sample(-1)}, {sample:{size_after:999,at:999}}]) {
    assert.deepEqual(run(input),{mode:'normal',evidence:'unknown',cleanupPages:0,allowNew:true});
    assert.equal(run({...input,previous:'paused'}).allowNew,false);
  }
  assert.equal(run({previous:'paused',policy:{enabled:false}}).allowNew,true);
  assert.throws(()=>run({policy:{...policy,pauseBytes:300}}));
});

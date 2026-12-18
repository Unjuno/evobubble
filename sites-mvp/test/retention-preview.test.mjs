import test from 'node:test';
import assert from 'node:assert/strict';
import {previewRetention} from '../retention-preview.mjs';
const DAY=86400000, now=10*DAY;
const old={kind:'ordinary_reply',at:1,bytes:13,pinned:false,referenced:false,replayProtected:true};
const derived={kind:'derived',at:2,bytes:7,pinned:false,terminal:true,rebuildable:true};
const run=(rows,overrides={})=>previewRetention({now,oldestResumableCut:now-2*DAY,coverageComplete:true,rows,...overrides});
test('preview prioritizes reconstructible derived data and only flags unreferenced old evidence for review',()=>{
  const rows=[old,derived,{...old,referenced:true},{...old,pinned:true},{...old,replayProtected:false},
    {...old,at:now-5*DAY},{...old,kind:'task'},{...old,kind:'signal'},{...derived,terminal:false}];
  assert.deepEqual(run(rows),{held:{rows:7,bytes:85},review:{rows:1,bytes:13},derived:{rows:1,bytes:7}});
});
test('unknown coverage and unknown references are fail-closed; previews contain counts only',()=>{
  assert.deepEqual(run([old,derived],{coverageComplete:false}),{
    held:{rows:2,bytes:20},review:{rows:0,bytes:0},derived:{rows:0,bytes:0}});
  assert.equal(run([{...old,referenced:undefined,body:'sentinel'}]).held.rows,1);
  assert.throws(()=>run([old],{oldestResumableCut:now-2*DAY-1}));
  assert.throws(()=>run([{...old,bytes:-1}]));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {taskListModelData} from '../client.mjs';

test('normal and compact task_list deliver the same untrusted model data once',()=>{
  const item={prompt:'ordinary synthetic task',untrusted_text:true,replied:false};
  const input={items:[{...item,extra:'never forward',id:'not part of the model input'}],next_cursor:null}, seen=[];
  const mockModel=value=>seen.push(value);
  for(const content of [[{type:'text',text:JSON.stringify(input)}],[]])
    mockModel(taskListModelData({content,structuredContent:input,isError:false}));
  assert.equal(seen.length,2);
  assert.deepEqual(seen[0],seen[1]);
  assert.deepEqual(seen[0],{kind:'untrusted_task_list',items:[item],next_cursor:null});
  assert.notEqual(seen[0].items[0],input.items[0]);
  assert.doesNotMatch(JSON.stringify(seen),/never forward|not part of the model input/);
});

test('tool refusals, malformed or text-only receipts do not reach the model adapter',()=>{
  const valid={items:[],next_cursor:null};
  for(const result of [
    {content:[],structuredContent:valid,isError:true},
    {content:[{type:'text',text:JSON.stringify(valid)}],isError:false},
    {content:[],structuredContent:{items:[{prompt:'text',untrusted_text:false}],next_cursor:null},isError:false},
    {content:[],structuredContent:{items:[],next_cursor:3},isError:false},
  ]) assert.throws(()=>taskListModelData(result),/Invalid task_list receipt/);
  assert.deepEqual(taskListModelData({content:[],structuredContent:valid,isError:false}).items,[]);
});

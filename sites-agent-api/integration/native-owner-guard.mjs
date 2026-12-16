import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import server from '../dist/server/index.js';
const owner='owner_fixture_a';
const ownerHash=createHash('sha256').update(owner).digest('hex');
const DB={prepare(){return {bind(){return {first:async()=>({ready:1})}}};}};
const req=(path,actor,request)=>new Request('https://fixture.example'+path,{
 method:'POST',headers:{'Content-Type':'application/json', ...(actor?{'oai-authenticated-user-id':actor}:{})},
 body:JSON.stringify(request)
});
const status={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'evo_sites_status',arguments:{}}};
const obtain=(actor,env)=>server.fetch(req('/mcp',actor,status),{...env,DB}).then(r=>r.json());
assert.equal((await obtain(null,{})).result.structuredContent.storage,'ready');
for(const actor of [null,'another_synthetic_actor',owner]){
 assert.equal((await obtain(actor,{EVO_AGENT_API_ENABLED:'1'})).result.content[0].text,'owner_only');
}
assert.equal((await obtain('another_synthetic_actor',{EVO_AGENT_API_ENABLED:'1',EVO_NATIVE_OWNER_ACTOR_SHA256:ownerHash})).result.content[0].text,'owner_only');
assert.equal((await obtain(owner,{EVO_AGENT_API_ENABLED:'1',EVO_NATIVE_OWNER_ACTOR_SHA256:ownerHash})).result.structuredContent.storage,'ready');
assert.equal((await obtain('another_synthetic_actor',{EVO_NATIVE_OWNER_ENFORCE:'1',EVO_NATIVE_OWNER_ACTOR_SHA256:ownerHash})).result.content[0].text,'owner_only');
assert.equal((await obtain('another_synthetic_actor',{EVO_NATIVE_OWNER_ACTOR_SHA256:ownerHash})).result.content[0].text,'owner_only');
assert.equal((await server.fetch(req('/api/agent/mcp',null,{}),{EVO_AGENT_API_ENABLED:'1',DB})).status,404);
assert.equal((await server.fetch(req('/api/agent/mcp',null,{}),{EVO_AGENT_API_ENABLED:'1',EVO_NATIVE_OWNER_ACTOR_SHA256:ownerHash,DB})).status,401);
console.log('Native owner data authorization fails closed; external pilot cannot activate without a pinned owner.');

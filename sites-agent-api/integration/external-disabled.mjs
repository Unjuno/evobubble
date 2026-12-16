import assert from 'node:assert/strict';
import server from '../dist/server/index.js';
const deniedDb=new Proxy({}, {get(){throw new Error('disabled path must not touch DB');}});
for (const path of ['/api/agent/mcp','/api/agent/enroll']){
 const response=await server.fetch(new Request('https://fixture.example'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}),{DB:deniedDb});
 assert.equal(response.status,404);
 assert.equal((await response.json()).error,'not_found');
}
const r=await server.fetch(new Request('https://fixture.example/api/agent/enroll',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}),{DB:deniedDb,EVO_AGENT_API_ENABLED:'1'});
assert.equal(r.status,404);
console.log('Composed Worker: new paths off by default; enrollment remains separately off.');

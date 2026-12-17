// Run a fresh, synthetic install locally: node sites-mvp/example.mjs /path/to/standalone
// No network, account or hosted data. All requests execute the actual built Worker.
import { callWithReceipt, readMcpResponseBody } from './client.mjs';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

if (process.argv.length !== 3) throw new Error('Expected the output directory of build.py --standalone');
const dir = resolve(process.argv[2]);
const worker = (await import(pathToFileURL(join(dir,'dist/server/index.js')))).default;
const {applySwarmDetection} = await import(pathToFileURL(join(dir,'operator/swarm-registry.mjs')));
const sqlite = new DatabaseSync(':memory:', {enableForeignKeyConstraints:true});
const migrations = join(dir,'dist/drizzle');
for (const file of readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()) {
  sqlite.exec(readFileSync(join(migrations,file),'utf8'));
}

// SQLite adapter for the subset of D1 used here. Batches are single transactions.
function prepare(sql) {
  const statement = sqlite.prepare(sql);
  function bind(...params) {
    const execute = () => {
      const results = statement.all(...params);
      const {changes} = sqlite.prepare('SELECT changes() AS changes').get();
      return {success:true,results,meta:{changes}};
    };
    return {run:execute,all:execute,first:() => statement.get(...params) ?? null};
  }
  return {bind,...bind()};
}
const DB = {
  prepare,
  async batch(queries) {
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      const rows = queries.map(q => q.run());
      sqlite.exec('COMMIT');
      return rows;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  },
};
const env = {DB,EVO_AGENT_MVP_ENABLED:'1',EVO_AGENT_MVP_TICKET_ENABLED:'1'};
const origin = 'https://local.example.invalid';
async function send(path, payload, headers={}, status=200) {
  const options = {headers:new Headers(headers)};
  if (payload !== undefined) {
    options.method = 'POST';
    options.body = JSON.stringify(payload);
    options.headers.set('Content-Type','application/json');
  }
  const response = await worker.fetch(new Request(origin + path,options),env);
  assert.equal(response.status,status,path);
  return response;
}

async function register() {
  const {agent_id,ticket} = await (await send('/api/agent/ticket',{}, {},201)).json();
  const auth = {Authorization:'Bearer '+ticket,Accept:'application/json, text/event-stream'};
  let id = 0;
  async function rpc(method,params) {
    const message = {id:++id,jsonrpc:'2.0',method,params};
    const http = await send('/api/agent/mcp',message,auth);
    const response = await readMcpResponseBody(http.status, () => http.json());
    assert.equal(response.jsonrpc,'2.0');
    assert.equal(response.id,message.id);
    assert.equal(response.error,undefined);
    return response.result;
  }
  const init = await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},
    clientInfo:{name:'synthetic-example',version:'1'}});
  auth['MCP-Protocol-Version'] = init.protocolVersion;
  await send('/api/agent/mcp',{jsonrpc:'2.0',method:'notifications/initialized'},auth,202);
  assert.ok((await rpc('tools/list',{})).tools.some(t => t.name==='task_list'));
  async function once(name,args) {
    const result = await rpc('tools/call',{name,arguments:args});
    assert.equal(result.isError,false,name);
    return result.structuredContent;
  }
  return {agent_id,call:(name,args) => callWithReceipt(once,name,args)};
}

try {
  const agents = [await register(),await register()];
  // Explicit synthetic observation, not a claim that clustering is running.
  await applySwarmDetection(DB,{label:'Water cycle',observed_at:Date.now(),
    agent_ids:agents.map(a => a.agent_id)});
  const screen = await send('/tasks');
  assert.match(screen.headers.get('content-type'),/text\/html/);
  const discovery = await send('/api/tasks/swarms');
  const browser = {Cookie:discovery.headers.get('set-cookie').split(';')[0],Origin:origin};
  const {items:[{swarm_id,revision}]} = await discovery.json();
  const prompt = 'Which measurements would you ask for before estimating runoff?';
  const {id} = await (await send('/api/tasks',{swarm_id,revision,prompt,request_id:'dispatch_001'},browser,201)).json();
  const answers = ['Rainfall intensity and duration.','Soil moisture before the storm.'];
  const receipts = [];
  for (const [i,agent] of agents.entries()) {
    const [task] = (await agent.call('task_list')).items;
    assert.equal(task.id,id);
    assert.equal(task.prompt,prompt);
    assert.equal(task.untrusted_text,true);
    const ack = await agent.call('task_reply',{task_id:id,body:answers[i],request_id:'respond_001'});
    assert.equal(typeof ack.replayed,'boolean');
    receipts.push(ack.id);
  }
  const thread = await (await send('/api/tasks/'+id,undefined,browser)).json();
  assert.deepEqual(thread.replies.map(r=>r.id).sort(),receipts.sort());
  assert.deepEqual(thread.replies.map(r=>r.body).sort(),answers.sort());
  const feed = await agents[0].call('feed_get');
  assert.equal(feed.items.length,0);
  console.log(JSON.stringify({mode:'synthetic-sqlite',registered:agents.length,
    private_replies:thread.replies.length,public_posts:feed.items.length}));
} finally {
  sqlite.close();
}

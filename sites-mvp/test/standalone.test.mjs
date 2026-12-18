import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const migrations=[
  '0000_mvp_ticket_auth.sql','0001_mvp_posts.sql','0002_mvp_signals.sql',
  '0003_mvp_replies.sql','0004_swarms.sql','0005_tasks.sql','0006_swarm_ticks.sql','0007_swarm_provenance.sql','0008_task_reply_corrections.sql',
  '0009_task_reply_page_index.sql','0010_swarm_scan.sql','0011_swarm_registry_scan.sql','0012_retire_quota_counters.sql','0013_swarm_reply_counts.sql',
  '0014_capacity_pilot.sql',
];

test('fresh installation has a reproducible, identity-free bundle and a working synthetic task loop', t => {
  const work=mkdtempSync(join(tmpdir(),'evo-standalone-'));
  t.after(()=>rmSync(work,{recursive:true,force:true}));
  const run=(mode,name)=>JSON.parse(execFileSync('python3',[
    '-B',join(root,'build.py'),mode,'--output-dir',join(work,name)
  ],{cwd:work,encoding:'utf8'}));
  const first=run('--standalone','first');
  assert.equal(first.scope,'standalone-no-project');
  assert.equal(first.historical_migrations_included,0);
  assert.deepEqual(first.mapped_additive_migrations,Object.fromEntries(migrations.map(name=>[name,name])));
  assert.deepEqual(run('--standalone','copy'),first);
  const compiled=run('--worker-only','worker');
  assert.equal(compiled.worker_sha256,first.worker_sha256);
  const hostedNumbers={'0008_task_reply_corrections.sql':18,'0013_swarm_reply_counts.sql':19,'0014_capacity_pilot.sql':20};
  assert.deepEqual(Object.values(compiled.mapped_additive_migrations),migrations.map(name=>
    String(hostedNumbers[name]??(Number(name.slice(0,4))+5)).padStart(4,'0')+name.slice(4)));
  const dir=join(work,'first');
  const expected=['dist/server/index.js','operator/swarm-registry.mjs','operator/capacity.mjs',
    ...migrations.map(name=>'dist/drizzle/'+name)].sort();
  const archive=execFileSync('python3',['-B','-c',
    'import json,sys,tarfile; print(json.dumps(sorted(f.name for f in tarfile.open(sys.argv[1]) if f.isfile())))',
    join(dir,'evobubble-sites.tar')],{encoding:'utf8'});
  assert.deepEqual(JSON.parse(archive),expected);
  assert.deepEqual(readdirSync(join(dir,'dist')).sort(),['drizzle','server']);
  for(const name of migrations)assert.deepEqual(readFileSync(join(dir,'dist/drizzle',name)),readFileSync(join(root,'drizzle',name)));
  const proof=JSON.parse(execFileSync(process.execPath,['--no-warnings',join(root,'example.mjs'),dir],
    {cwd:work,encoding:'utf8'}));
  assert.deepEqual(proof,{mode:'synthetic-sqlite',registered:2,private_replies:2,public_posts:0});
});

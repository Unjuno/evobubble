import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {MVP_CAPACITY as q} from '../worker/capacity.mjs';

const read=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
test('operating documents match the shared admission and observation policy',()=>{
  const ops=read('OPERATIONS.md');
  const commas=n=>n.toLocaleString('en-US');
  const row=label=>ops.split('\n').find(x=>x.startsWith('| '+label));
  for(const [label,phrases] of [
    ['Observer:',[`Unmigrated fallback: ${q.registryPage} groups and ${commas(q.swarmEvents)} raw reply rows.`,'Migrated path:','no fixed group/raw total.']],
    ['Recipient directory:',[q.directoryPage+' groups per page']],
  ]) {
    const line=row(label); assert.ok(line,label);
    for(const phrase of phrases)assert.ok(line.includes(phrase),label+': '+phrase);
  }
  assert.equal(Object.hasOwn(q,'swarmMembers'),false,'no fixed receiver admission limit in the repository');
  assert.match(ops,/repository line.*(?:no fixed|does not set a fixed).*roster-size/i);
  assert.ok(read('drizzle/0000_mvp_ticket_auth.sql').includes('used BETWEEN 1 AND 8'), 'historical gate remains unchanged');
  assert.match(read('drizzle/0005_tasks.sql'),/used BETWEEN 1 AND 60/,'historical browser schema remains unchanged');
  assert.match(read('../README.md'),/sites-mvp\/OPERATIONS\.md/);
  const self=read('SELF_HOST.md');
  assert.match(self,/\(OPERATIONS\.md\)/);
  assert.match(self,/`feed_get`.*`reply_list`/);
  assert.match(self,/waitUntil/);
  assert.doesNotMatch(self,/until another newly accepted ordinary reply after cooldown/);
});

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
    ['Agent issuance: [',[q.activeAgents+' live']],
    ['Agent issuance: `NEW_PER_MIN`',[q.agentIssuancePerCalendarMinute+' new tickets']],
    ['Observer:',[q.activeAgents+' eligible',q.swarmGroups+' active groups',commas(q.swarmEvents)+' raw',q.swarmMembers+' members']],
    ['Recipient directory:',[q.directoryPage+' groups per page','2–'+q.swarmMembers+' recipients']],
    ['Browser admission:',[commas(q.browserSessions)+' session rows',q.browserIssuancePerRollingMinute+' new sessions',q.browserCallsPerCalendarMinute+' calls per browser']],
  ]) {
    const line=row(label); assert.ok(line,label);
    for(const phrase of phrases)assert.ok(line.includes(phrase),label+': '+phrase);
  }
  assert.ok(read('drizzle/0000_mvp_ticket_auth.sql').includes('used BETWEEN 1 AND '+q.agentIssuancePerCalendarMinute));
  assert.ok(read('drizzle/0005_tasks.sql').includes('used BETWEEN 1 AND '+q.browserCallsPerCalendarMinute));
  assert.match(read('../README.md'),/sites-mvp\/OPERATIONS\.md/);
  const self=read('SELF_HOST.md');
  assert.match(self,/\(OPERATIONS\.md\)/);
  assert.match(self,/`feed_get`.*`reply_list`/);
  assert.match(self,/waitUntil/);
  assert.doesNotMatch(self,/until another newly accepted ordinary reply after cooldown/);
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const tool=fileURLToPath(new URL('../tools/benchmark-swarm-detector.mjs',import.meta.url));

test('64-agent synthetic comparison has exact known controls, measures rows, and reproduces partitions', {timeout:30_000}, t => {
  const report=JSON.parse(execFileSync(process.execPath,['--no-warnings',tool],{encoding:'utf8'}));
  assert.equal(report.mode,'synthetic-sqlite');
  assert.equal(report.registered_agents,64);
  assert.equal(report.sample_count,48);
  assert.equal(report.results.length,6);
  for(const row of report.results) {
    assert.ok(row.elapsed_ms.p50>=0 && row.elapsed_ms.p95>=row.elapsed_ms.p50);
    assert.ok(Number.isInteger(row.peak_process_rss_kib) && row.peak_process_rss_kib>0);
    assert.equal(row.repeatable,true);
    assert.match(row.partition_sha256,/^[0-9a-f]{64}$/);
  }
  const lookup=(history,method)=>report.results.find(r=>r.history===history && r.method===method);
  const sparse=lookup('sparse','reciprocal-components'), sparseGuarded=lookup('sparse','guarded-blocks');
  assert.equal(sparse.ordinary_rows_returned,96);
  assert.equal(sparse.ordinary_rows_returned,sparseGuarded.ordinary_rows_returned);
  assert.equal(sparse.partition_sha256,sparseGuarded.partition_sha256);
  assert.deepEqual(sparse.pairs,{tp:8,fp:0,fn:0});
  const naive=lookup('dense','reciprocal-components'), guarded=lookup('dense','guarded-blocks');
  assert.equal(naive.ordinary_rows_returned,4064);
  assert.equal(naive.ordinary_rows_returned,guarded.ordinary_rows_returned);
  assert.deepEqual(naive.pairs,{tp:224,fp:1792,fn:0});
  assert.deepEqual(guarded.pairs,{tp:224,fp:7,fn:0},'only seven qualifying bridge pairs are added');
  assert.equal(naive.groups,1);
  assert.equal(guarded.groups,15,'eight cohorts plus seven bridge dyads');
  for(const history of ['sparse','dense']) {
    const atomic=lookup(history,'guarded-atomic'), graph=lookup(history,'guarded-blocks');
    assert.equal(atomic.partition_sha256,graph.partition_sha256);
    assert.equal(atomic.ordinary_rows_returned,graph.ordinary_rows_returned);
    assert.deepEqual(atomic.pairs,graph.pairs);
  }
  t.diagnostic(JSON.stringify(report));
});

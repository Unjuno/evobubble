"""Synthetic candidate-record reduction; never a network capacity benchmark."""
import json
import random
import time
from pathlib import Path
from partitioned_selection import summarize_shard,merge
from evobubble.policies import Evidence,POLICIES,select

def main():
    out=[]
    for n,shards in ((1000,10),(10000,100),(100000,100)):
        rng=random.Random(20261214+n)
        groups=[[] for _ in range(shards)]
        for i in range(n):
            count=rng.randrange(1,100)
            row=(f'a{i:06d}',Evidence(rng.randrange(count+1),count,count))
            groups[i%shards].append(row)
        rows=[row for group in groups for row in group]
        for key in ('wilson@1','elastic_wilson@1'):
            p=POLICIES[key]
            start=time.perf_counter()
            expected=select(rows,p)
            centralized=time.perf_counter()-start
            start=time.perf_counter()
            summaries=[summarize_shard(str(i),'fixture',g,p) for i,g in enumerate(groups)]
            result=merge(summaries,p,'fixture',[str(i) for i in range(shards)])
            partitioned=time.perf_counter()-start
            assert result['members']==tuple(r['agent'] for r in expected if r['member'])
            out.append({'agents':n,'shards':shards,'policy':key,
                'centralized_input_records':n,'summary_candidate_records':result['transmitted_candidates'],
                'shard_metadata_records':shards,'eligible':result['eligible'],
                'members':len(result['members']),'exact_match':True,
                'centralized_seconds':centralized,'partitioned_serial_seconds':partitioned})
    result={'cases':out,'limits':'Generated evidence records, one process, partition summaries computed serially. No database, network, independent-host throughput, or live membership activation. Shards assumed disjoint and complete.'}
    Path(__file__).with_name('results.json').write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps(result,indent=2))
if __name__=='__main__':main()

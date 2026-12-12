"""Independent small-state oracle and complete private CLI workflow."""
import contextlib
import io
import itertools
import json
import os
import tempfile
import unittest
from pathlib import Path
from benchmark import main as benchmark_main
from score import main as score_main,score


class PilotAuditTests(unittest.TestCase):
    def test_missing_bounds_match_all_binary_completions(self):
        manifest={'panels':{'selection':['s'],'feedback':['f'],'pre':['p1','p2'],'post':['q1','q2']},
                  'cohorts':[{'cohort_id':a,'arm':a,'agent_ids':[a]} for a in 'ABCD']}
        rows=[{'agent_id':a,'phase':p,'task_id':q,'status':'correct' if i%2 else 'wrong'}
              for i,a in enumerate('ABCD') for p,qs in [('pre',['p1','p2']),('post',['q1','q2'])] for q in qs]
        missing=[0,3,4,7,8,11,12,15]
        for i in missing:rows[i]['status']='missing'
        expected=score(manifest,rows)['contrasts']
        completions={k:[] for k in expected}
        for values in itertools.product(('correct','wrong'),repeat=len(missing)):
            fixture=[dict(r) for r in rows]
            for i,v in zip(missing,values):fixture[i]['status']=v
            for key,val in score(manifest,fixture)['contrasts'].items():
                completions[key].append(val['estimate'])
        for k,v in completions.items():
            self.assertEqual(expected[k]['missing_sensitivity_bounds'],[min(v),max(v)])

    def test_cli_generation_to_scoring(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);pilot=root/'private'
            old=os.umask(0o077)
            try:
                with contextlib.redirect_stdout(io.StringIO()) as stdout:
                    benchmark_main(['generate',str(pilot),'--per-domain','2'])
                commitment=json.loads(stdout.getvalue())['benchmark_commitment']
                keyfile=pilot/'answer_key.json'
                key=json.loads(keyfile.read_text())
                cohorts=root/'cohorts.json'
                cohorts.write_text(json.dumps([{'cohort_id':a,'arm':a,'agent_ids':[a]} for a in 'ABCD']))
                prompts=root/'pre.json';manifest=root/'manifest.json';observations=root/'observations.csv'
                benchmark_main(['prompts',str(keyfile),'pre',str(prompts),'--commitment',commitment])
                benchmark_main(['manifest',str(keyfile),str(cohorts),str(manifest),'--commitment',commitment])
                replies=root/'replies.jsonl'
                rows=[{'agent_id':a,'phase':p,'task_id':q['task_id'],'response':str(q['answer'])}
                      for a in 'ABCD' for p in ('pre','post') for q in key['panels'][p]]
                replies.write_text(''.join(json.dumps(r)+'\n' for r in rows))
                benchmark_main(['grade',str(keyfile),str(replies),str(observations),'--commitment',commitment])
                with contextlib.redirect_stdout(io.StringIO()) as out:
                    score_main([str(manifest),str(observations)])
                result=json.loads(out.getvalue())
                self.assertEqual(result['decision'],'NOT_EVALUATED')
                self.assertEqual(result['contrasts']['feedback_given_selection_D_minus_B']['estimate'],0)
                self.assertEqual(len(result['by_domain']),3)
                self.assertTrue(all('answer' not in x for x in json.loads(prompts.read_text())['tasks']))
                self.assertEqual(keyfile.stat().st_mode&0o777,0o600)
                self.assertEqual(observations.stat().st_mode&0o777,0o600)
            finally:os.umask(old)

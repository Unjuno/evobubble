"""Offline research adapter for observed data only. Not a runtime MCP policy.

Inputs are externally adjudicated binary correctness and answer acceptance.
Missing responses must be handled by the pilot protocol, not silently imputed
as observed answers. No network, model calls, or automated account changes.
"""
from dataclasses import dataclass
import numpy as np
from budget_v09 import choose_pair, top

POLICY_ID = "rank_screen_pair_32_12@1"


@dataclass(frozen=True)
class Plan:
    candidate_ids: tuple[str, ...]
    screening_tasks: tuple[str, ...]
    finalist_ids: tuple[str, ...]
    total_questions: int
    screen_size: int
    screening_correctness: tuple[tuple[bool, ...], ...]

    @property
    def evaluations(self):
        return len(self.candidate_ids)*self.screen_size + len(self.finalist_ids)*(self.total_questions-self.screen_size)


def _ids(values):
    ids=tuple(values)
    if not ids or any(not isinstance(x,str) or not x for x in ids) or len(set(ids))!=len(ids):
        raise ValueError("IDs must be nonempty unique strings")
    return ids


def _binary(values,shape):
    a=np.asarray(values)
    if a.shape!=shape or a.dtype.kind not in "biu" or not np.all((a==0)|(a==1)):
        raise ValueError("Expected complete binary observations of declared shape")
    return a.astype(bool)


def screen(candidate_ids, task_ids, correctness, *, finalist_count=12, total_questions=256):
    """Input order fixes ties; callers must predeclare it before assessment."""
    ids=_ids(candidate_ids)
    tasks=_ids(task_ids)
    if type(finalist_count) is not int or not 2<=finalist_count<=len(ids):
        raise ValueError("Invalid finalist count")
    if type(total_questions) is not int or total_questions<=len(tasks):
        raise ValueError("Need a separate, positive additional assessment budget")
    y=_binary(correctness,(len(ids),len(tasks)))
    keep=np.sort(top(y,finalist_count))
    return Plan(ids,tasks,tuple(ids[i] for i in keep),total_questions,len(tasks),tuple(tuple(map(bool,y[i])) for i in keep))


def select(plan, finalist_ids, task_ids, correctness, accepted):
    """Only the frozen finalists and disjoint task IDs are permitted.

    First columns correspond to the screening tasks in their original order.
    The remaining columns are additional observed assessments, not holdout
    outcome data. The result is a proposal for a temporary two-agent team.
    """
    if not isinstance(plan,Plan):
        raise ValueError("Invalid plan")
    ids=_ids(finalist_ids)
    tasks=_ids(task_ids)
    if ids!=plan.finalist_ids or len(tasks)!=plan.total_questions or tasks[:plan.screen_size]!=plan.screening_tasks:
        raise ValueError("Observations do not match the frozen screening plan")
    y=_binary(correctness,(len(ids),len(tasks)))
    a=_binary(accepted,y.shape)
    if not np.array_equal(y[:,:plan.screen_size],np.asarray(plan.screening_correctness,dtype=bool)):
        raise ValueError("Screening correctness must match the frozen evidence")
    pair=choose_pair(y,a)
    policy_id=POLICY_ID if (len(plan.candidate_ids),plan.screen_size,len(ids),plan.total_questions)==(48,32,12,256) else "rank_screen_pair_experimental@1"
    return {"policy_id":policy_id,"team":[ids[i] for i in pair],
            "evaluation_responses":plan.evaluations,"production_applied":False}

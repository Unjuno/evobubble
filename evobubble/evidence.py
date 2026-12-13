"""Revision-aware memoization of exponential evidence, not authoritative data.

Raw outcomes remain the source of truth. SQLite triggers version each group in
the same transaction as outcome changes. Only read-only snapshots populate the
bounded cache; a rolled-back write cannot publish a reused revision.
"""
from collections import OrderedDict
from dataclasses import dataclass
import hashlib
import math
import struct
from .policies import Evidence, aggregate, select

TABLE = 'evidence_revisions'
MAX_EXTENSIONS = 128
TRIGGERS = ('evidence_revision_insert','evidence_revision_delete','evidence_revision_update')
DDL = (
    """CREATE TABLE evidence_revisions(
      agent TEXT NOT NULL, version INTEGER NOT NULL, domain TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision>0),
      outcome_count INTEGER NOT NULL CHECK(outcome_count>=0),
      PRIMARY KEY(agent,version,domain),
      FOREIGN KEY(agent,version) REFERENCES versions(agent,v))""",
    """CREATE TRIGGER evidence_revision_insert AFTER INSERT ON outcomes BEGIN
      INSERT INTO evidence_revisions VALUES (NEW.agent,NEW.version,NEW.domain,1,1)
      ON CONFLICT(agent,version,domain) DO UPDATE SET
        revision=revision+1,outcome_count=outcome_count+1;
      END""",
    """CREATE TRIGGER evidence_revision_delete AFTER DELETE ON outcomes BEGIN
      UPDATE evidence_revisions SET revision=revision+1,outcome_count=outcome_count-1
      WHERE agent=OLD.agent AND version=OLD.version AND domain=OLD.domain;
      END""",
    """CREATE TRIGGER evidence_revision_update AFTER UPDATE ON outcomes BEGIN
      UPDATE evidence_revisions SET revision=revision+1,outcome_count=outcome_count-1
      WHERE agent=OLD.agent AND version=OLD.version AND domain=OLD.domain;
      INSERT INTO evidence_revisions VALUES (NEW.agent,NEW.version,NEW.domain,1,1)
      ON CONFLICT(agent,version,domain) DO UPDATE SET
        revision=revision+1,outcome_count=outcome_count+1;
      END""",
)
class EvidenceStateError(Exception):
    pass

def check_triggers(c):
    names={r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='outcomes'")}
    if not set(TRIGGERS)<=names:
        raise EvidenceStateError('evidence_revision_triggers_missing')

def ensure_schema(c):
    """Called in an existing writer transaction. Additive legacy migration."""
    if not c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_revisions'").fetchone():
        c.execute(DDL[0])
        c.execute("""INSERT INTO evidence_revisions
            SELECT agent,version,domain,1,COUNT(*) FROM outcomes
            GROUP BY agent,version,domain""")
        for ddl in DDL[1:]:
            c.execute(ddl)
    verify_revisions(c)

def verify_revisions(c):
    """Optional for legacy snapshots. Compare counts against raw outcomes."""
    if not c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_revisions'").fetchone():
        return
    check_triggers(c)
    actual={(a,v,d):n for a,v,d,n in c.execute(
        "SELECT agent,version,domain,COUNT(*) FROM outcomes GROUP BY agent,version,domain")}
    stored={(a,v,d):n for a,v,d,n in c.execute(
        "SELECT agent,version,domain,outcome_count FROM evidence_revisions WHERE outcome_count>0")}
    if actual!=stored:
        raise EvidenceStateError('evidence_revision_counts_inconsistent')

@dataclass(frozen=True)
class Summary:
    anchor: float
    evidence: Evidence
    signature: bytes
    extensions: int = 0

    def at(self,now,policy):
        if now<self.anchor:
            return None
        factor=math.exp(-(now-self.anchor)*0.6931471805599453/(policy.half_life_hours*3600))
        return Evidence(self.evidence.successes*factor,self.evidence.total*factor,self.evidence.count)

def summarize(rows,policy):
    anchor=max(t for _,t in rows)
    # Equal sequences can be safely treated as equal near a ranking tie.
    h=hashlib.sha256(b"full\0")
    for correct,created in rows:
        h.update(struct.pack('!Bd',correct,created))
    return Summary(anchor,aggregate(rows,anchor,policy),h.digest())

def _rows(c,agent,version,domain):
    # Explicit deterministic order for identical histories. The legacy
    # candidate scan remains available for borderline decision replay.
    return [(r[0],r[1]) for r in c.execute(
        "SELECT correct,created FROM outcomes WHERE agent=? AND version=? AND domain=? ORDER BY created,rowid",
        (agent,version,domain))]

def _tail(c,agent,version,domain,anchor):
    """The existing (agent,version,domain,created) index serves this suffix."""
    return [(r[0],r[1]) for r in c.execute(
        "SELECT correct,created FROM outcomes WHERE agent=? AND version=? AND domain=? AND created>? ORDER BY created,rowid",
        (agent,version,domain,anchor))]


def extend(summary,tail,policy):
    """Combine two exponential sums at the latest anchor. No mutation."""
    fresh=summarize(tail,policy)
    previous=summary.at(fresh.anchor,policy)
    h=hashlib.sha256(b"append\0"+summary.signature+fresh.signature)
    return Summary(fresh.anchor, Evidence(previous.successes+fresh.evidence.successes,
                   previous.total+fresh.evidence.total,previous.count+fresh.evidence.count),
                   h.digest(),summary.extensions+1)


class EvidenceCache:
    """Caller serializes access. Bounded, in-process, disposable."""
    def __init__(self,limit=4096):
        if type(limit) is not int or limit<1:
            raise ValueError('invalid cache limit')
        self.limit=limit
        self.entries=OrderedDict()
        self.latest={}

    @staticmethod
    def _group(key):
        return (*key[:3],key[-1])

    def _publish(self,key,summary):
        self.entries[key]=summary
        group=self._group(key)
        current=self.latest.get(group)
        if current is None or key[3]>=current[3]:
            self.latest[group]=key
        while len(self.entries)>self.limit:
            old,_=self.entries.popitem(last=False)
            group=self._group(old)
            if self.latest.get(group)==old:
                del self.latest[group]

    def _extend(self,c,key,policy):
        prior=self.latest.get(self._group(key))
        if prior is None:return None
        old=self.entries.get(prior)
        # Insert => revision +1, count +1; delete => +1,-1;
        # update => +2,0 (or an old/new group change). Equal positive
        # deltas exclude any committed non-insert changes to this group.
        delta=key[4]-prior[4]
        if old is None or old.extensions>=MAX_EXTENSIONS or delta<=0 or key[3]-prior[3]!=delta:
            return None
        tail=_tail(c,*key[:3],old.anchor)
        # Equal/backdated timestamps, or any incomplete suffix, require
        # the full deterministic reference scan. No rowid watermark.
        if len(tail)!=delta:return None
        return extend(old,tail,policy)

    def candidates(self,c,domain,policy,now):
        publish=bool(c.execute('PRAGMA query_only').fetchone()[0])
        entries=c.execute("""SELECT a.id,a.version,COALESCE(r.revision,0),COALESCE(r.outcome_count,0)
          FROM agents a LEFT JOIN evidence_revisions r
          ON r.agent=a.id AND r.version=a.version AND r.domain=?
          WHERE a.revoked=0 AND a.restricted=0 ORDER BY a.id""",(domain,)).fetchall()
        result=[];signatures={}
        for agent,version,revision,count in entries:
            if count==0:
                result.append((agent,Evidence(0.,0.,0)))
                signatures[agent]=b''
                continue
            key=(agent,version,domain,revision,count,policy.half_life_hours)
            summary=self.entries.get(key)
            rows=None
            if summary is None:
                summary=self._extend(c,key,policy)
                if summary is None:
                    rows=_rows(c,agent,version,domain)
                    if len(rows)!=count:
                        raise EvidenceStateError('evidence_revision_counts_inconsistent')
                    summary=summarize(rows,policy)
                if publish:self._publish(key,summary)
            elif publish:
                self.entries.move_to_end(key)
            ev=summary.at(now,policy)
            if ev is None:
                # Clock regression or imported future timestamps: the
                # historical clamp at weight 1 is not factorizable here.
                ev=aggregate(rows if rows is not None else _rows(c,agent,version,domain),now,policy)
            result.append((agent,ev));signatures[agent]=summary.signature
        return result,signatures

def borderline(candidates,ranked,signatures,policy):
    """Conservative numeric replay guard, not a certified error bound.

    Re-run the legacy raw calculation near admission thresholds and when
    distinct sequences nearly tie across the capacity boundary. Equal
    ordered histories remain equal under either calculation.
    """
    evs=dict(candidates)
    tol=lambda e:1e-10+1e-12*e.count
    for row in ranked:
        e=evs[row['agent']]
        t=tol(e)
        if e.count>=policy.min_count and abs(e.total-policy.min_count/2)<=t*max(1.,e.total):
            return True
        if e.count>=policy.min_count and e.total>=policy.min_count/2 and abs(row['score']-policy.floor)<=t:
            return True
    inside=[r for r in ranked if r['member']]
    outside=[r for r in ranked if r['reason']=='capacity']
    if inside and outside:
        boundary=inside[-1]['score']
        max_tol=max(tol(e) for e in evs.values())
        near=[r for r in inside+outside if abs(r['score']-boundary)<=2*max_tol]
        if len({signatures[r['agent']] for r in near})>1 and any(not r['member'] for r in near):
            return True
    return False

def rank_cached(cache,c,domain,policy,now,reference):
    candidates,signatures=cache.candidates(c,domain,policy,now)
    ranked=select(candidates,policy)
    if borderline(candidates,ranked,signatures,policy):
        return select(reference(c,domain,policy,now),policy)
    return ranked

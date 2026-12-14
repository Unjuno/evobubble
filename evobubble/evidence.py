"""Revision-aware memoization of exponential evidence, not authoritative data.

Raw outcomes remain the source of truth. SQLite triggers version each group in
the same transaction as outcome changes. Only read-only snapshots populate the
bounded cache; a rolled-back write cannot publish a reused revision.
"""
from collections import OrderedDict
from dataclasses import dataclass
import hashlib
import json
import math
import struct
from .policies import Evidence, aggregate, select, compact_selection

TABLE = 'evidence_revisions'
MAX_EXTENSIONS = 128
CHECKPOINT_FORMAT = 'anchored_summary_v1'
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
    created_revisions=not c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_revisions'").fetchone()
    if created_revisions:
        c.execute(DDL[0])
        c.execute("""INSERT INTO evidence_revisions
            SELECT agent,version,domain,1,COUNT(*) FROM outcomes
            GROUP BY agent,version,domain""")
        for ddl in DDL[1:]:
            c.execute(ddl)
    c.execute('''CREATE TABLE IF NOT EXISTS evidence_checkpoints(
      agent TEXT NOT NULL, version INTEGER NOT NULL, domain TEXT NOT NULL,
      half_life REAL NOT NULL, revision INTEGER NOT NULL, outcome_count INTEGER NOT NULL,
      payload TEXT NOT NULL, checksum TEXT NOT NULL,
      PRIMARY KEY(agent,version,domain,half_life),
      FOREIGN KEY(agent,version) REFERENCES versions(agent,v))''')
    if created_revisions:c.execute('DELETE FROM evidence_checkpoints')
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


def _checkpoint_digest(key,payload):
    return hashlib.sha256(json.dumps([list(key[:-1])+[float(key[-1])],payload],separators=(',',':'),
                                    allow_nan=False).encode()).hexdigest()

def _load_checkpoint(c,key):
    row=c.execute('''SELECT revision,outcome_count,payload,checksum FROM evidence_checkpoints
        WHERE agent=? AND version=? AND domain=? AND half_life=?''',(*key[:3],key[-1])).fetchone()
    if row is None:return None
    revision,count,payload,checksum=row
    stored=(*key[:3],revision,count,key[-1])
    try:
        if revision>key[3] or count<1 or _checkpoint_digest(stored,payload)!=checksum:return None
        tag,anchor,success,total,sig,extensions=json.loads(payload)
        if tag!=CHECKPOINT_FORMAT:return None
        if not all(type(x) in (int,float) and math.isfinite(x) for x in (anchor,success,total)):return None
        if not 0<=success<=total<=count+1e-8*count or total<1:return None
        if type(extensions) is not int or not 0<=extensions<=MAX_EXTENSIONS:return None
        signature=bytes.fromhex(sig)
        if len(signature)!=32:return None
        return stored,Summary(anchor,Evidence(success,total,count),signature,extensions)
    except (ValueError,TypeError,OverflowError):return None

def _store_checkpoint(c,key,summary):
    payload=json.dumps([CHECKPOINT_FORMAT,summary.anchor,summary.evidence.successes,
        summary.evidence.total,summary.signature.hex(),summary.extensions],
        separators=(',',':'),allow_nan=False)
    c.execute('''INSERT INTO evidence_checkpoints VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(agent,version,domain,half_life) DO UPDATE SET
        revision=excluded.revision,outcome_count=excluded.outcome_count,
        payload=excluded.payload,checksum=excluded.checksum''',
        (*key[:3],key[-1],key[3],key[4],payload,_checkpoint_digest(key,payload)))

def _extend_from(c,key,prior,old,policy):
    delta=key[4]-prior[4]
    if old.extensions>=MAX_EXTENSIONS or delta<=0 or key[3]-prior[3]!=delta:return None
    tail=_tail(c,*key[:3],old.anchor)
    if len(tail)!=delta:return None
    return extend(old,tail,policy)

def _rebuild(c,key,policy):
    rows=_rows(c,*key[:3])
    if len(rows)!=key[4] or not rows:raise EvidenceStateError('evidence_revision_counts_inconsistent')
    return summarize(rows,policy),rows

def prepare_checkpoints(c,domain,policy):
    # Operator action: rebuild all current, nonempty eligible groups from raw
    # history, once, inside a writer transaction. No agent data changes.
    c.execute('''DELETE FROM evidence_checkpoints WHERE domain=? AND
        NOT EXISTS(SELECT 1 FROM agents a WHERE a.id=evidence_checkpoints.agent
        AND a.version=evidence_checkpoints.version AND a.revoked=0 AND a.restricted=0)''',(domain,))
    groups=c.execute('''SELECT a.id,a.version,r.revision,r.outcome_count
        FROM agents a JOIN evidence_revisions r
        ON r.agent=a.id AND r.version=a.version AND r.domain=?
        WHERE a.revoked=0 AND a.restricted=0 AND r.outcome_count>0''',(domain,)).fetchall()
    for agent,version,revision,count in groups:
        key=(agent,version,domain,revision,count,policy.half_life_hours)
        summary,_=_rebuild(c,key,policy)
        _store_checkpoint(c,key,summary)
    return len(groups)

def refresh_checkpoint(c,agent,version,domain,policy):
    # Only maintain groups explicitly prepared by the operator.
    if not c.execute('''SELECT 1 FROM evidence_checkpoints WHERE
        agent=? AND version=? AND domain=? AND half_life=?''',
        (agent,version,domain,policy.half_life_hours)).fetchone():return
    revision,count=c.execute('''SELECT revision,outcome_count FROM evidence_revisions
        WHERE agent=? AND version=? AND domain=?''',(agent,version,domain)).fetchone()
    key=(agent,version,domain,revision,count,policy.half_life_hours)
    old=_load_checkpoint(c,key)
    summary=None
    if old:
        prior,previous=old
        summary=previous if prior==key else _extend_from(c,key,prior,previous,policy)
    if summary is None:summary,_=_rebuild(c,key,policy)
    _store_checkpoint(c,key,summary)

class EvidenceCache:
    """Caller serializes access. Bounded, in-process, disposable."""
    def __init__(self,limit=4096,checkpoints_enabled=False):
        if type(limit) is not int or limit<1:
            raise ValueError('invalid cache limit')
        self.limit=limit
        self.checkpoints_enabled=checkpoints_enabled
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
        if old is None:return None
        return _extend_from(c,key,prior,old,policy)

    def candidates(self,c,domain,policy,now):
        publish=bool(c.execute('PRAGMA query_only').fetchone()[0])
        entries=c.execute("""SELECT a.id,a.version,COALESCE(r.revision,0),COALESCE(r.outcome_count,0)
          FROM agents a LEFT JOIN evidence_revisions r
          ON r.agent=a.id AND r.version=a.version AND r.domain=?
          WHERE a.revoked=0 AND a.restricted=0 ORDER BY a.id""",(domain,)).fetchall()
        result=[];signatures={}
        checkpoint_available=None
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
                if summary is None and self.checkpoints_enabled:
                    if checkpoint_available is None:
                        checkpoint_available=bool(c.execute('SELECT 1 FROM evidence_checkpoints WHERE domain=? AND half_life=? LIMIT 1',(domain,policy.half_life_hours)).fetchone())
                    stored=_load_checkpoint(c,key) if checkpoint_available else None
                    if stored:
                        prior,previous=stored
                        summary=previous if prior==key else _extend_from(c,key,prior,previous,policy)
                if summary is None:
                    summary,rows=_rebuild(c,key,policy)
                if publish:self._publish(key,summary)
            elif publish:
                self.entries.move_to_end(key)
            ev=summary.at(now,policy)
            if ev is None:
                # Clock regression or imported future timestamps: the
                # historical clamp at weight 1 is not factorizable here.
                ev=aggregate(rows if rows is not None else _rows(c,agent,version,domain),now,policy)
            result.append((agent,ev))
            # Preserve the conservative arithmetic-path tie guard.
            signatures[agent]=(summary.signature,summary.anchor,
                               summary.evidence.successes,summary.evidence.total)
        return result,signatures

def verify_checkpoints(c):
    if not c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_checkpoints'").fetchone():return
    if not c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_revisions'").fetchone():
        if c.execute('SELECT 1 FROM evidence_checkpoints LIMIT 1').fetchone():
            raise EvidenceStateError('invalid_evidence_checkpoint')
        return
    from dataclasses import replace
    from .policies import POLICIES
    for agent,version,domain,half_life,revision,count in c.execute('''SELECT p.agent,p.version,p.domain,p.half_life,p.revision,p.outcome_count
        FROM evidence_checkpoints p JOIN evidence_revisions r
        ON p.agent=r.agent AND p.version=r.version AND p.domain=r.domain
        WHERE p.revision=r.revision AND p.outcome_count=r.outcome_count'''):
        key=(agent,version,domain,revision,count,half_life)
        if type(half_life) not in (int,float) or not math.isfinite(half_life) or half_life<=0:raise EvidenceStateError('invalid_evidence_checkpoint')
        stored=_load_checkpoint(c,key)
        if stored is None:raise EvidenceStateError('invalid_evidence_checkpoint')
        policy=replace(POLICIES['wilson@1'],half_life_hours=half_life)
        expected,_=_rebuild(c,key,policy)
        actual=stored[1]
        if (actual.anchor!=expected.anchor or (actual.extensions==0 and actual.signature!=expected.signature)
            or not math.isclose(actual.evidence.total,expected.evidence.total,rel_tol=1e-10,abs_tol=1e-11)
            or not math.isclose(actual.evidence.successes,expected.evidence.successes,rel_tol=1e-10,abs_tol=1e-11)):
            raise EvidenceStateError('invalid_evidence_checkpoint')

def borderline(candidates,ranked,signatures,policy):
    """Conservative numeric replay guard, not a certified error bound.

    Re-run the legacy raw calculation near admission thresholds and when
    distinct sequences or rounding paths nearly tie across the capacity boundary.
    Equal encoded histories with equal anchored sums retain identical scores.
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

def compact_cached(cache,c,domain,policy,now,reference,own=None):
    candidates,signatures=cache.candidates(c,domain,policy,now)
    result,replay=compact_selection(candidates,policy,own,signatures)
    if replay:
        result,_=compact_selection(reference(c,domain,policy,now),policy,own)
    return result

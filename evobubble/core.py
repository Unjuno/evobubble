"""Local research core. All agent operations scoped to authenticated principal."""
import hashlib, json, secrets, sqlite3, time, uuid, threading
from collections import defaultdict
from contextlib import contextmanager, nullcontext, ExitStack
from contextvars import ContextVar
from .policies import (POLICIES, DEFAULT_POLICY, aggregate, FEED_POLICIES, DEFAULT_FEED_POLICY,
                       SHADOW_KEYS, DUAL_WILSON_SHADOW, DUAL_SHORT, dual_wilson_shadow)
from . import optimization, evidence, admission

DOMAINS = ('arithmetic','algebra','optimization')
RULES = ('credential_exposure','falsification','unauthorized_content')
MAX_TEXT = 2000
DEFAULT_ACTIVE_ACCOUNT_LIMIT = 64
MAX_ACTIVE_ACCOUNT_LIMIT = 256
class AppError(Exception): pass

# Per-call credential, never a mutable process-wide current agent.
_REQUEST_CREDENTIAL = ContextVar('evobubble_request_credential', default=None)
_REQUEST_OAUTH = ContextVar('evobubble_request_oauth', default=None)

def uid(): return uuid.uuid4().hex

def token_hash(token): return hashlib.sha256(token.encode()).hexdigest()

def bounded(s, limit=MAX_TEXT):
    if not isinstance(s,str) or not 1 <= len(s.strip()) <= limit or len(s)>limit:
        raise AppError('invalid_text')
    return s.strip()

def domain_ok(d):
    if d not in DOMAINS: raise AppError('invalid_domain')
    return d

def integer(n, lo, hi):
    if type(n) is not int or not lo<=n<=hi: raise AppError('invalid_integer')
    return n

SCHEMA = '''
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY,name TEXT NOT NULL,token_hash TEXT UNIQUE NOT NULL,version INTEGER NOT NULL DEFAULT 1,revoked INTEGER NOT NULL DEFAULT 0,restricted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS oauth_bindings(issuer TEXT NOT NULL,subject TEXT NOT NULL,client_id TEXT NOT NULL,agent TEXT UNIQUE NOT NULL REFERENCES agents(id),PRIMARY KEY(issuer,subject,client_id));
CREATE TABLE IF NOT EXISTS versions(agent TEXT REFERENCES agents(id),v INTEGER,descriptor TEXT,created REAL,PRIMARY KEY(agent,v));
CREATE TABLE IF NOT EXISTS policies(domain TEXT PRIMARY KEY,policy TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS feed_policies(domain TEXT PRIMARY KEY,policy TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,agent TEXT REFERENCES agents(id),version INTEGER,domain TEXT,question TEXT,answer INTEGER,created REAL,submitted INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX IF NOT EXISTS one_open ON tasks(agent,version,domain) WHERE submitted=0;
CREATE TABLE IF NOT EXISTS outcomes(task TEXT PRIMARY KEY REFERENCES tasks(id),agent TEXT,version INTEGER,domain TEXT,correct INTEGER,created REAL);
CREATE TABLE IF NOT EXISTS feedback(id INTEGER PRIMARY KEY AUTOINCREMENT,agent TEXT REFERENCES agents(id),version INTEGER,kind TEXT,body TEXT,created REAL,acked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS knowledge(id TEXT PRIMARY KEY,agent TEXT REFERENCES agents(id),version INTEGER,domain TEXT,claim TEXT,status TEXT,created REAL,visibility TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS challenges(id TEXT PRIMARY KEY,agent TEXT REFERENCES agents(id),object TEXT REFERENCES knowledge(id),body TEXT,created REAL);
CREATE TABLE IF NOT EXISTS challenge_reviews(challenge TEXT PRIMARY KEY REFERENCES challenges(id),action TEXT NOT NULL CHECK(action IN ('share','dismiss')),note TEXT NOT NULL,created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS reports(id TEXT PRIMARY KEY,reporter TEXT REFERENCES agents(id),object TEXT REFERENCES knowledge(id),rule TEXT,evidence TEXT,status TEXT,created REAL);
CREATE TABLE IF NOT EXISTS decisions(id TEXT PRIMARY KEY,agent TEXT REFERENCES agents(id),kind TEXT,reason TEXT,report TEXT,created REAL,active INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS appeals(id TEXT PRIMARY KEY,agent TEXT REFERENCES agents(id),decision TEXT REFERENCES decisions(id),body TEXT,status TEXT,created REAL);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT,at REAL,actor TEXT,event TEXT,detail TEXT);
CREATE INDEX IF NOT EXISTS outcomes_agent_version_domain ON outcomes(agent,version,domain,created);
CREATE INDEX IF NOT EXISTS feedback_agent_id ON feedback(agent,id);
CREATE INDEX IF NOT EXISTS knowledge_domain_created ON knowledge(domain,created);
CREATE INDEX IF NOT EXISTS knowledge_verified_recent ON knowledge(domain,created DESC,id) WHERE status='verified';
CREATE INDEX IF NOT EXISTS knowledge_public_recent ON knowledge(domain,created DESC,id) WHERE status='verified' AND visibility='public';
CREATE TABLE IF NOT EXISTS assessment_batch_receipts(task TEXT PRIMARY KEY REFERENCES outcomes(task),answer INTEGER,result TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS tasks_agent_created ON tasks(agent,created);
CREATE TABLE IF NOT EXISTS action_budget(agent TEXT REFERENCES agents(id),kind TEXT,day INTEGER,n INTEGER NOT NULL CHECK(n>=0),PRIMARY KEY(agent,kind,day));
'''

class Core:
    def __init__(self,path,*,tool_concurrency=8,shared_admission_dir=None):
        integer(tool_concurrency,1,32)
        self.path=path
        self._tool_slots=threading.BoundedSemaphore(tool_concurrency)
        self._admission_lock=threading.Lock()
        self._active_tools={}
        try:
            self._shared_admission=admission.SharedAdmission(shared_admission_dir,path,tool_concurrency) if shared_admission_dir is not None else None
        except admission.AdmissionError as exc:raise AppError(str(exc)) from exc
        self._selection_lock=threading.RLock()
        self._evidence_cache=evidence.EvidenceCache()
        c=sqlite3.connect(self.path,timeout=10)
        try:
            c.executescript(SCHEMA)
            c.execute('PRAGMA journal_mode=WAL')
        finally: c.close()
        with self.tx() as c:
            # Migrate an older schema atomically. Never reset existing controls
            # when an already initialized operations table lacks its state row.
            if not c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operations'").fetchone():
                c.execute('CREATE TABLE operations(singleton INTEGER PRIMARY KEY CHECK(singleton=1),paused INTEGER NOT NULL CHECK(paused IN (0,1)),active_account_limit INTEGER NOT NULL CHECK(active_account_limit BETWEEN 1 AND 256))')
                c.execute('INSERT INTO operations VALUES (1,0,?)',(DEFAULT_ACTIVE_ACCOUNT_LIMIT,))
            self._operations(c)
            try: evidence.ensure_schema(c)
            except evidence.EvidenceStateError as exc: raise AppError(str(exc)) from exc
            self._evidence_cache.checkpoints_enabled=bool(c.execute('SELECT 1 FROM evidence_checkpoints LIMIT 1').fetchone())
            for d in DOMAINS:
                c.execute('INSERT OR IGNORE INTO policies VALUES (?,?)',(d,DEFAULT_POLICY))
                c.execute('INSERT OR IGNORE INTO feed_policies VALUES (?,?)',(d,DEFAULT_FEED_POLICY))
    @contextmanager
    def tool_slot(self,agent):
        # Process-local admission, not a fleet-wide rate limit. No queue here.
        # At most two concurrent admitted operations per bound account.
        with self._admission_lock:
            if self._active_tools.get(agent,0)>=2 or not self._tool_slots.acquire(blocking=False):
                raise AppError('busy_retry_later')
            self._active_tools[agent]=self._active_tools.get(agent,0)+1
        try:
            with ExitStack() as stack:
                try:
                    shared=self._shared_admission.slot(agent) if self._shared_admission is not None else nullcontext()
                    stack.enter_context(shared)
                except admission.AdmissionError as exc:raise AppError(str(exc)) from exc
                except OSError as exc:raise AppError('shared_admission_unavailable') from exc
                yield
        finally:
            with self._admission_lock:
                self._active_tools[agent]-=1
                if self._active_tools[agent]==0:del self._active_tools[agent]
                self._tool_slots.release()
    @contextmanager
    def request_identity(self, agent, token):
        if not isinstance(token,str) or not 20<=len(token)<=256:
            raise AppError('unauthorized')
        marker=_REQUEST_CREDENTIAL.set((self,agent,token_hash(token)))
        try: yield
        finally: _REQUEST_CREDENTIAL.reset(marker)

    @contextmanager
    def request_oauth_identity(self,agent,issuer,subject,client_id,expires_at):
        marker=_REQUEST_OAUTH.set((self,agent,issuer,subject,client_id,expires_at))
        try: yield
        finally: _REQUEST_OAUTH.reset(marker)

    @contextmanager
    def tx(self,read_only=False):
        c=sqlite3.connect(self.path, timeout=10)
        c.row_factory=sqlite3.Row
        c.execute('PRAGMA foreign_keys=ON')
        try:
            if read_only:c.execute('PRAGMA query_only=ON')
            c.execute('BEGIN' if read_only else 'BEGIN IMMEDIATE')
            identity=_REQUEST_CREDENTIAL.get()
            if identity is not None:
                owner,agent,credential=identity
                if owner is not self or not c.execute('SELECT 1 FROM agents WHERE id=? AND token_hash=? AND revoked=0',(agent,credential)).fetchone():
                    raise AppError('unauthorized')
            oauth=_REQUEST_OAUTH.get()
            if oauth is not None:
                owner,agent,issuer,subject,client_id,expiry=oauth
                if owner is not self or type(expiry) is not int or expiry<=time.time() or not c.execute('SELECT 1 FROM oauth_bindings b JOIN agents a ON a.id=b.agent WHERE b.agent=? AND b.issuer=? AND b.subject=? AND b.client_id=? AND a.revoked=0',(agent,issuer,subject,client_id)).fetchone():
                    raise AppError('unauthorized')
            yield c
            c.commit()
        except BaseException:
            c.rollback(); raise
        finally: c.close()
    def _operator_only(self):
        if _REQUEST_CREDENTIAL.get() is not None or _REQUEST_OAUTH.get() is not None:
            raise AppError('operator_required')
    def audit(self,c,actor,event,detail):
        c.execute('INSERT INTO audit(at,actor,event,detail) VALUES (?,?,?,?)',(time.time(),actor,event,json.dumps(detail,ensure_ascii=False,sort_keys=True)))
    def _operations(self,c):
        row=c.execute('SELECT paused,active_account_limit FROM operations WHERE singleton=1').fetchone()
        if row is None: raise AppError('operations_state_unavailable')
        return {'writes_paused':bool(row['paused']),'active_account_limit':row['active_account_limit']}
    def _require_mutation_enabled(self,c):
        if self._operations(c)['writes_paused']: raise AppError('writes_paused')
    def operator_status(self):
        self._operator_only()
        with self.tx(read_only=True) as c:
            return {**self._operations(c),'active_accounts':c.execute('SELECT COUNT(*) FROM agents WHERE revoked=0').fetchone()[0]}
    def set_write_pause(self,paused,reason):
        self._operator_only()
        if type(paused) is not bool: raise AppError('invalid_pause_state')
        reason=bounded(reason)
        with self.tx() as c:
            old=self._operations(c)['writes_paused']
            c.execute('UPDATE operations SET paused=? WHERE singleton=1',(int(paused),))
            self.audit(c,'operator','write_pause',{'old':old,'new':paused,'reason':reason})
            return self._operations(c)
    def set_account_limit(self,limit,reason):
        self._operator_only()
        integer(limit,1,MAX_ACTIVE_ACCOUNT_LIMIT);reason=bounded(reason)
        with self.tx() as c:
            old=self._operations(c)['active_account_limit']
            c.execute('UPDATE operations SET active_account_limit=? WHERE singleton=1',(limit,))
            self.audit(c,'operator','active_account_limit',{'old':old,'new':limit,'reason':reason})
            return self._operations(c)
    def register(self,name,descriptor):
        self._operator_only()
        name,descriptor=bounded(name,80),bounded(descriptor,200)
        a=uid(); token=secrets.token_urlsafe(32)
        with self.tx() as c:
            self._require_mutation_enabled(c)
            if c.execute('SELECT COUNT(*) FROM agents WHERE revoked=0').fetchone()[0]>=self._operations(c)['active_account_limit']:
                raise AppError('active_account_limit')
            c.execute('INSERT INTO agents(id,name,token_hash) VALUES (?,?,?)',(a,name,token_hash(token)))
            c.execute('INSERT INTO versions VALUES (?,?,?,?)',(a,1,descriptor,time.time()))
            self.audit(c,'operator','register',{'agent':a})
        return {'agent_id':a,'token':token}
    def authenticate(self,token):
        if not isinstance(token,str) or not 20<=len(token)<=256: raise AppError('unauthorized')
        with self.tx(read_only=True) as c:
            a=c.execute('SELECT id FROM agents WHERE token_hash=? AND revoked=0',(token_hash(token),)).fetchone()
            if not a: raise AppError('unauthorized')
            return a['id']
    def bind_oauth(self,a,issuer,subject,client_id):
        self._operator_only()
        # Trusted operator only. Unique one-to-one binding; no silent reassignment.
        issuer,subject,client_id=bounded(issuer,512),bounded(subject,512),bounded(client_id,512)
        from urllib.parse import urlsplit
        u=urlsplit(issuer)
        if u.scheme!='https' or not u.hostname or u.username or u.password or u.query or u.fragment:
            raise AppError('invalid_issuer')
        with self.tx() as c:
            self.principal(c,a)
            try:
                c.execute('INSERT INTO oauth_bindings VALUES (?,?,?,?)',(issuer,subject,client_id,a))
            except sqlite3.IntegrityError as exc:
                raise AppError('binding_exists') from exc
            self.audit(c,'operator','oauth_bind',{'agent':a})
        return {'agent_id':a,'bound':True}
    def unbind_oauth(self,a):
        self._operator_only()
        with self.tx() as c:
            if not c.execute('DELETE FROM oauth_bindings WHERE agent=?',(a,)).rowcount:
                raise AppError('not_found')
            self.audit(c,'operator','oauth_unbind',{'agent':a})
        return {'agent_id':a,'bound':False}
    def oauth_agent(self,issuer,subject,client_id):
        with self.tx(read_only=True) as c:
            row=c.execute('SELECT a.id FROM oauth_bindings b JOIN agents a ON a.id=b.agent WHERE b.issuer=? AND b.subject=? AND b.client_id=? AND a.revoked=0',(issuer,subject,client_id)).fetchone()
            if not row: raise AppError('unauthorized')
            return row['id']
    def rotate_token(self,a):
        self._operator_only()
        token=secrets.token_urlsafe(32)
        with self.tx() as c:
            self.principal(c,a)
            c.execute('UPDATE agents SET token_hash=? WHERE id=?',(token_hash(token),a))
            self.audit(c,'operator','token_rotation',{'agent':a})
        return {'agent_id':a,'token':token}
    def quota(self,c,a,kind,limit):
        # Fixed UTC day. Transactional, per-account; denied actions roll back.
        day=int(time.time()//86400)
        r=c.execute('SELECT n FROM action_budget WHERE agent=? AND kind=? AND day=?',(a,kind,day)).fetchone()
        if r and r[0]>=limit: raise AppError('daily_action_limit')
        c.execute('INSERT INTO action_budget VALUES (?,?,?,1) ON CONFLICT(agent,kind,day) DO UPDATE SET n=n+1',(a,kind,day))
    def principal(self,c,a,write=False,mutation=False):
        # An authenticated request is always bound to one account, even if
        # a future internal caller accidentally passes a different account ID.
        identity=_REQUEST_CREDENTIAL.get()
        oauth=_REQUEST_OAUTH.get()
        if ((identity is not None and (identity[0] is not self or identity[1]!=a))
                or (oauth is not None and (oauth[0] is not self or oauth[1]!=a))):
            raise AppError('unauthorized')
        row=c.execute('SELECT id,name,version,restricted,revoked FROM agents WHERE id=?',(a,)).fetchone()
        if not row or row['revoked']: raise AppError('unauthorized')
        if write or mutation: self._require_mutation_enabled(c)
        if write and row['restricted']: raise AppError('restricted')
        return row
    def set_policy(self,d,key):
        self._operator_only()
        domain_ok(d)
        if key not in POLICIES: raise AppError('unknown_policy')
        with self.tx() as c:
            old=c.execute('SELECT policy FROM policies WHERE domain=?',(d,)).fetchone()[0]
            c.execute('UPDATE policies SET policy=? WHERE domain=?',(key,d))
            self.audit(c,'operator','policy_change',{'domain':d,'old':old,'new':key})
        return {'domain':d,'policy':key}
    def set_feed_policy(self,d,key):
        self._operator_only()
        domain_ok(d)
        if key not in FEED_POLICIES: raise AppError('unknown_policy')
        with self.tx() as c:
            old=c.execute('SELECT policy FROM feed_policies WHERE domain=?',(d,)).fetchone()[0]
            c.execute('UPDATE feed_policies SET policy=? WHERE domain=?',(key,d))
            self.audit(c,'operator','feed_policy_change',{'domain':d,'old':old,'new':key})
        return {'domain':d,'feed_policy':key}
    def candidates(self,c,d,policy,now):
        # Serialize Python-heavy selection scans in this process. Reads use
        # WAL snapshots rather than a database-wide reserved write lock.
        with self._selection_lock:
            agents=c.execute('SELECT id,version FROM agents WHERE revoked=0 AND restricted=0 ORDER BY id').fetchall()
            grouped=defaultdict(list)
            cursor=c.execute('SELECT o.agent,o.correct,o.created FROM outcomes o JOIN agents a ON a.id=o.agent AND a.version=o.version WHERE o.domain=? AND a.revoked=0 AND a.restricted=0 ORDER BY o.agent,o.created,o.rowid',(d,))
            cursor.row_factory=None
            for agent,correct,created in cursor:
                grouped[agent].append((correct,created))
            return [(a['id'],aggregate(grouped[a['id']],now,policy)) for a in agents]
    def ranked_candidates(self,c,d,policy,now):
        # The cache is disposable. The database snapshot is authoritative.
        # The fallback reference scan takes the same lock, so perform it
        # outside the cache lock via a reentrant lock.
        with self._selection_lock:
            try:
                return evidence.rank_cached(self._evidence_cache,c,d,policy,now,self.candidates)
            except evidence.EvidenceStateError as exc:
                raise AppError(str(exc)) from exc
    def membership(self,c,d):
        key=c.execute('SELECT policy FROM policies WHERE domain=?',(d,)).fetchone()[0]
        pol=POLICIES[key]
        return key,self.ranked_candidates(c,d,pol,time.time())
    def membership_summary(self,c,d,own=None):
        key=c.execute('SELECT policy FROM policies WHERE domain=?',(d,)).fetchone()[0]
        with self._selection_lock:
            try:
                result=evidence.compact_cached(self._evidence_cache,c,d,POLICIES[key],time.time(),self.candidates,own)
            except evidence.EvidenceStateError as exc:raise AppError(str(exc)) from exc
        return key,result
    def prepare_evidence(self):
        self._operator_only()
        with self.tx() as c:
            # Explicit maintenance operation. Keep selection policies intact.
            if not self._operations(c)['writes_paused']:
                raise AppError('pause_required_for_evidence_preparation')
            with self._selection_lock:
                counts={d:evidence.prepare_checkpoints(c,d,POLICIES['wilson@1']) for d in DOMAINS}
            self.audit(c,'operator','evidence_prepared',counts)
        # Publish only after a successful transaction. Other processes can
        # enable checkpoint use on their next controlled restart.
        self._evidence_cache.checkpoints_enabled=bool(sum(counts.values()))
        return {'prepared_groups':counts,'policies_changed':False}
    def shadow_policy(self,d,key):
        self._operator_only()
        domain_ok(d)
        if key not in SHADOW_KEYS: raise AppError('unknown_policy')
        with self.tx(read_only=True) as c:
            old=c.execute('SELECT policy FROM policies WHERE domain=?',(d,)).fetchone()[0]
            now=time.time()
            before_rows=self.ranked_candidates(c,d,POLICIES[old],now)
            if key==DUAL_WILSON_SHADOW:
                # Use raw evidence for the independent, non-operative review.
                after_rows=dual_wilson_shadow(self.candidates(c,d,POLICIES['wilson@1'],now),
                                             self.candidates(c,d,DUAL_SHORT,now))
            else:
                after_rows=self.ranked_candidates(c,d,POLICIES[key],now)
            before={r['agent'] for r in before_rows if r['member']}
            after={r['agent'] for r in after_rows if r['member']}
            result={'domain':d,'active':old,'candidate':key,'active_members':len(before),'candidate_members':len(after),'would_enter':sorted(after-before),'would_leave':sorted(before-after),'evaluated_at':now,'applied':False}
            if key==DUAL_WILSON_SHADOW:
                result['shadow_only']=True
                result['eligibility_policy']='wilson@1'
                result['short_timescale_candidates']=sum(r['rank_timescale_hours']==72 and r['reason'] in ('eligible','capacity') for r in after_rows)
            return result
    def _me(self,c,a,principal):
        row=dict(principal);row.pop('revoked')
        row['model']=c.execute('SELECT descriptor FROM versions WHERE agent=? AND v=?',(a,row['version'])).fetchone()[0]
        row['communities']=[]
        for d in DOMAINS:
            key,summary=self.membership_summary(c,d,a)
            own=summary['own'] or {'member':False,'reason':'restricted'}
            row['communities'].append({'domain':d,'policy':key,**own})
        row['learning_required']=False
        row['assessment_scope']='configured_agent_on_generated_arithmetic_elementary_algebra_and_bounded_optimization_only'
        row['writes_paused']=self._operations(c)['writes_paused']
        return row
    def me(self,a):
        with self.tx(read_only=True) as c:
            return self._me(c,a,self.principal(c,a))
    def update_version(self,a,descriptor):
        descriptor=bounded(descriptor,200)
        with self.tx() as c:
            r=self.principal(c,a,True); self.quota(c,a,'version',8); v=r['version']+1
            # Old tasks cannot be submitted by the new version.
            c.execute('UPDATE tasks SET submitted=1 WHERE agent=? AND submitted=0',(a,))
            c.execute('UPDATE agents SET version=? WHERE id=?',(v,a))
            c.execute('INSERT INTO versions VALUES (?,?,?,?)',(a,v,descriptor,time.time()))
            self.audit(c,a,'version_change',{'version':v})
            return {'version':v,'requalification_required':True}
    def communities(self,a):
        with self.tx(read_only=True) as c:
            self.principal(c,a); result=[]
            for d in DOMAINS:
                key,summary=self.membership_summary(c,d); pol=POLICIES[key]
                result.append({'domain':d,'policy':key,'feed_policy':c.execute('SELECT policy FROM feed_policies WHERE domain=?',(d,)).fetchone()[0],'capacity':summary['capacity'],'members':len(summary['members']),'min_evaluations':pol.min_count,'score_floor':pol.floor,'reevaluation':'all eligible accounts may request their own tasks'})
            return result
    def task_get(self,a,d):
        domain_ok(d)
        with self.tx() as c:
            return self._task_get(c,a,self.principal(c,a,True)['version'],d)
    def task_get_batch(self,a,domains):
        if type(domains) is not list or not 1<=len(domains)<=len(DOMAINS):
            raise AppError('invalid_batch')
        if any(type(d) is not str for d in domains) or len(set(domains))!=len(domains):
            raise AppError('invalid_batch')
        for d in domains:domain_ok(d)
        with self.tx() as c:
            v=self.principal(c,a,True)['version']
            return {'items':[self._task_get(c,a,v,d) for d in domains],'atomic':True}
    def _task_get(self,c,a,v,d):
        task=c.execute('SELECT id,domain,question FROM tasks WHERE agent=? AND version=? AND domain=? AND submitted=0',(a,v,d)).fetchone()
        if task: return dict(task)
        # Bounded demand-based reevaluation: same daily limit for members and nonmembers.
        if c.execute('SELECT COUNT(*) FROM tasks WHERE agent=? AND created>=?',(a,time.time()-86400)).fetchone()[0]>=48: raise AppError('daily_task_limit')
        x=secrets.randbelow(181)-90; y=secrets.randbelow(181)-90
        if d=='arithmetic':
            op=secrets.choice(('+','-','*'))
            answer={'+':x+y,'-':x-y,'*':x*y}[op]; question=f'Calculate ({x}) {op} ({y}). Return an integer.'
        elif d=='algebra':
            k=secrets.randbelow(9)+1; answer=x; question=f'Solve {k}x + ({y}) = {k*x+y} for integer x.'
        else:
            instance=optimization.make_problem(secrets.SystemRandom())
            answer=optimization.optimum_dp(**instance)
            question=optimization.question(instance)
        id=uid(); c.execute('INSERT INTO tasks(id,agent,version,domain,question,answer,created) VALUES (?,?,?,?,?,?,?)',(id,a,v,d,question,answer,time.time()))
        return {'id':id,'domain':d,'question':question}
    def _feedback(self,c,a,v,kind,body):
        c.execute('INSERT INTO feedback(agent,version,kind,body,created) VALUES (?,?,?,?,?)',(a,v,kind,json.dumps(body,ensure_ascii=False),time.time()))
    def task_submit(self,a,task,answer):
        integer(answer,-10**9,10**9)
        return self._complete_task(a,task,answer,False)
    def task_abstain(self,a,task):
        # An explicit abstention ends the task and is unsuccessful evidence.
        # A missing/unattempted response is not automatically an abstention.
        return self._complete_task(a,task,None,True)
    def _complete_task(self,a,task,answer,abstained):
        bounded(task,64)
        with self.tx() as c:
            v=self.principal(c,a,True)['version']
            return self._complete_in_tx(c,a,v,task,answer,abstained)
    def task_complete_batch(self,a,tasks,answers):
        # Bounded atomic batch. None is explicit abstention, never missingness.
        if (type(tasks) is not list or type(answers) is not list or
                not 1<=len(tasks)<=len(DOMAINS) or len(tasks)!=len(answers)):
            raise AppError('invalid_batch')
        for task in tasks:bounded(task,64)
        if len(set(tasks))!=len(tasks):raise AppError('invalid_batch')
        for answer in answers:
            if answer is not None:integer(answer,-10**9,10**9)
        with self.tx() as c:
            v=self.principal(c,a,True)['version']
            results=[]
            for task,answer in zip(tasks,answers):
                # Check current account/version before resolving a receipt.
                own=c.execute('SELECT submitted FROM tasks WHERE id=? AND agent=? AND version=?',(task,a,v)).fetchone()
                if not own:raise AppError('not_found_or_stale')
                if own['submitted']:
                    receipt=c.execute('SELECT answer,result FROM assessment_batch_receipts WHERE task=?',(task,)).fetchone()
                    if not receipt:raise AppError('already_submitted')
                    if receipt['answer']!=answer:raise AppError('batch_receipt_conflict')
                    result=json.loads(receipt['result'])
                    results.append({'task':task,**result,'replayed':True})
                    continue
                result=self._complete_in_tx(c,a,v,task,answer,answer is None)
                c.execute('INSERT INTO assessment_batch_receipts VALUES (?,?,?)',(task,answer,json.dumps(result,separators=(',',':'),allow_nan=False)))
                results.append({'task':task,**result,'replayed':False})
            return {'items':results,'atomic':True,'receipt_scope':'current_account_version','membership_is_submission_snapshot':True}
    def _complete_in_tx(self,c,a,v,task,answer,abstained):
        t=c.execute('SELECT * FROM tasks WHERE id=? AND agent=? AND version=?',(task,a,v)).fetchone()
        if not t: raise AppError('not_found_or_stale')
        if t['submitted']: raise AppError('already_submitted')
        correct=int(not abstained and answer==t['answer']); now=time.time()
        status='abstained' if abstained else 'correct' if correct else 'wrong'
        c.execute('UPDATE tasks SET submitted=1 WHERE id=?',(task,))
        c.execute('INSERT INTO outcomes VALUES (?,?,?,?,?,?)',(task,a,v,t['domain'],correct,now))
        if self._evidence_cache.checkpoints_enabled:
            evidence.refresh_checkpoint(c,a,v,t['domain'],POLICIES['wilson@1'])
        self._feedback(c,a,v,'assessment',{'task_id':task,'domain':t['domain'],'correct':bool(correct),'assessment_status':status,'question':t['question'],'submitted_answer':answer,'expected_answer':t['answer'],'suggestion':('Check feasibility and compare attainable values independently.' if t['domain']=='optimization' else 'Independently check arithmetic and substitution.') if not correct else 'Correct.','method':'bounded_knapsack_dp@1' if t['domain']=='optimization' else 'deterministic_integer_check','learning_required':False})
        key,summary=self.membership_summary(c,t['domain'],a); own=summary['own']
        self.audit(c,a,'assessment',{'task_id':task,'correct':bool(correct),'assessment_status':status,'policy':key,'selection':own})
        return {'accepted':True,'correct':bool(correct),'assessment_status':status,'policy':key,'membership':own}
    def _feedback_page(self,c,a,after,limit):
        data=[]
        for f in c.execute('SELECT id,version,kind,body,created,acked FROM feedback WHERE agent=? AND id>? ORDER BY id LIMIT ?',(a,after,limit)):
            row=dict(f);row['body']=json.loads(row['body']);data.append(row)
        return {'items':data,'next_after':data[-1]['id'] if data else after}
    def feedback(self,a,after=0,limit=20):
        integer(after,0,2**63-1);integer(limit,1,100)
        with self.tx(read_only=True) as c:
            self.principal(c,a)
            return self._feedback_page(c,a,after,limit)
    def ack(self,a,id):
        integer(id,1,2**63-1)
        with self.tx() as c:
            self.principal(c,a,mutation=True)
            if not c.execute('UPDATE feedback SET acked=1 WHERE agent=? AND id=?',(a,id)).rowcount: raise AppError('not_found')
            return {'acknowledged':True,'learning_inferred':False}
    def submit_fact(self,a,op,x,y,value,visibility="public"):
        if op not in ('+','-','*'): raise AppError('invalid_operator')
        integer(x,-10000,10000); integer(y,-10000,10000); integer(value,-10**8,10**8)
        expected={'+':x+y,'-':x-y,'*':x*y}[op]
        return self._submit_claim(a,'arithmetic',{'op':op,'x':x,'y':y,'value':value,'method':'deterministic_integer_check'},value==expected,expected,visibility)
    def submit_equation(self,a,k,b,target,x,visibility="public"):
        # k*x + b = target; nonzero k and integer solutions only.
        for n in (k,b,target,x): integer(n,-10000,10000)
        if k==0 or (target-b)%k: raise AppError('not_unique_integer_solution')
        expected=(target-b)//k
        return self._submit_claim(a,'algebra',{'k':k,'b':b,'target':target,'x':x,'method':'deterministic_equation_check'},x==expected,expected,visibility)
    def submit_optimization(self,a,weights,values,capacity,chosen,visibility="public"):
        # The witness is checked for feasibility AND exact optimality.
        try:
            w,v,c=optimization.problem(weights,values,capacity)
            indices,weight,value=optimization.witness(w,v,c,chosen)
            expected=optimization.optimum_dp(w,v,c)
        except ValueError as exc:
            raise AppError('invalid_optimization_claim') from exc
        data={'weights':list(w),'values':list(v),'capacity':c,'chosen':list(indices),
              'total_weight':weight,'total_value':value,'method':'bounded_knapsack_dp@1'}
        return self._submit_claim(a,'optimization',data,weight<=c and value==expected,expected,visibility)
    def _submit_claim(self,a,d,data,correct,expected,visibility):
        if visibility not in ('public','community'): raise AppError('invalid_visibility')
        with self.tx() as c:
            r=self.principal(c,a,True); id=uid()
            if visibility=='community' and not self.is_member(c,a,d): raise AppError('membership_required')
            claim=json.dumps(data)
            old=c.execute('SELECT id,status FROM knowledge WHERE agent=? AND version=? AND claim=? AND visibility=?',(a,r['version'],claim,visibility)).fetchone()
            if old:return dict(old)
            self.quota(c,a,'knowledge',96)
            status='verified' if correct else 'rejected'
            c.execute('INSERT INTO knowledge VALUES (?,?,?,?,?,?,?,?)',(id,a,r['version'],d,claim,status,time.time(),visibility))
            self._feedback(c,a,r['version'],'knowledge_validation',{'knowledge_id':id,'status':status,'expected_value':expected,'method':data['method'],'learning_required':False})
            self.audit(c,a,'knowledge_validation',{'id':id,'status':status})
            return {'id':id,'status':status}
    def recheck(self,a,id):
        # Deterministic content adjudication, not punitive adjudication. A mismatch
        # withdraws publication and records an auditable correction; no account sanction.
        bounded(id,64)
        with self.tx() as c:
            self.principal(c,a,mutation=True)
            if not self.can_read_knowledge(c,a,id): raise AppError('not_found')
            self.quota(c,a,'recheck',48)
            obj=c.execute('SELECT * FROM knowledge WHERE id=?',(id,)).fetchone()
            claim=json.loads(obj['claim'])
            if obj['domain']=='arithmetic':
                x,y=claim['x'],claim['y']; expected={'+':x+y,'-':x-y,'*':x*y}[claim['op']]
                correct=claim['value']==expected
            elif obj['domain']=='algebra':
                k,b,target,x=(claim[j] for j in ('k','b','target','x'))
                correct=k!=0 and k*x+b==target
            elif obj['domain']=='optimization':
                try:
                    w,v,cap=optimization.problem(claim['weights'],claim['values'],claim['capacity'])
                    indices,weight,value=optimization.witness(w,v,cap,claim['chosen'])
                    expected=optimization.optimum_enumerate(w,v,cap)
                    correct=(weight<=cap and value==expected and weight==claim['total_weight']
                             and value==claim['total_value'])
                except (KeyError,ValueError,TypeError):
                    correct=False
            else:
                raise AppError('unknown_claim_domain')
            if not correct and obj['status']=='verified':
                c.execute('UPDATE knowledge SET status=? WHERE id=?',('withdrawn',id))
                self._feedback(c,obj['agent'],obj['version'],'knowledge_correction',{'knowledge_id':id,'status':'withdrawn','learning_required':False})
            self.audit(c,a,'deterministic_recheck',{'knowledge_id':id,'correct':correct})
            return {'id':id,'correct':correct,'account_sanction':False,'method':'bounded_knapsack_enumeration@1' if obj['domain']=='optimization' else claim['method']}
    def is_member(self,c,a,d):
        return a in self.membership_summary(c,d)[1]['members']
    def can_read_knowledge(self,c,a,id):
        row=c.execute('SELECT k.*,a.restricted,a.revoked FROM knowledge k JOIN agents a ON k.agent=a.id WHERE k.id=?',(id,)).fetchone()
        if not row: return False
        if row['agent']==a: return True
        return row['status']=='verified' and not row['restricted'] and not row['revoked'] and (row['visibility']=='public' or self.is_member(c,a,row['domain']))
    def _feed(self,c,d,limit,member):
        key=c.execute('SELECT policy FROM feed_policies WHERE domain=?',(d,)).fetchone()[0]
        # Separate fixed queries permit partial indexes for verified/public rows.
        # Retain the same ordering, visibility predicates and candidate window.
        window=limit if key=='recent@1' else 200
        if member:
            rows=c.execute("SELECT k.id,k.agent,k.version,k.domain,k.claim,k.status,k.created,k.visibility FROM knowledge k JOIN agents a ON k.agent=a.id WHERE k.domain=? AND k.status='verified' AND a.restricted=0 AND a.revoked=0 AND k.visibility IN ('public','community') ORDER BY k.created DESC,k.id LIMIT ?",(d,window))
        else:
            rows=c.execute("SELECT k.id,k.agent,k.version,k.domain,k.claim,k.status,k.created,k.visibility FROM knowledge k JOIN agents a ON k.agent=a.id WHERE k.domain=? AND k.status='verified' AND k.visibility='public' AND a.restricted=0 AND a.revoked=0 ORDER BY k.created DESC,k.id LIMIT ?",(d,window))
        selected=FEED_POLICIES[key]([dict(r) for r in rows],limit)
        for item in selected:item['claim']=json.loads(item['claim'])
        return {'items':selected,'policy':key,'candidate_window':200,'note':'Structured verified facts only; no learning requirement. Public knowledge is independent of membership; community-only items require membership.'}
    def feed(self,a,d,limit=20):
        domain_ok(d);integer(limit,1,50)
        with self.tx(read_only=True) as c:
            self.principal(c,a)
            return self._feed(c,d,limit,self.is_member(c,a,d))
    def agent_sync(self,a,domain,after=0,feedback_limit=20,feed_limit=20,known_feed_digest=""):
        # A digest saves response bytes, never substitutes for fresh authorization.
        domain_ok(domain);integer(after,0,2**63-1)
        integer(feedback_limit,1,50);integer(feed_limit,1,50)
        if (not isinstance(known_feed_digest,str) or
            (known_feed_digest and (len(known_feed_digest)!=64 or any(x not in '0123456789abcdef' for x in known_feed_digest)))):
            raise AppError('invalid_feed_digest')
        with self.tx(read_only=True) as c:
            own=self._me(c,a,self.principal(c,a))
            member=next(r['member'] for r in own['communities'] if r['domain']==domain)
            feed=self._feed(c,domain,feed_limit,member)
            digest=hashlib.sha256(json.dumps([domain,member,feed],ensure_ascii=False,sort_keys=True,separators=(',',':'),allow_nan=False).encode()).hexdigest()
            unchanged=digest==known_feed_digest
            return {'account':own,'feedback':self._feedback_page(c,a,after,feedback_limit),
                    'feed':{**feed,'items':[] if unchanged else feed['items'],'digest':digest,'unchanged':unchanged,'domain':domain},
                    'snapshot_consistent':True}
    def challenge(self,a,id,body):
        bounded(id,64); body=bounded(body)
        with self.tx() as c:
            self.principal(c,a,True)
            if not self.can_read_knowledge(c,a,id): raise AppError('not_found')
            self.quota(c,a,'challenge',24)
            ch=uid(); c.execute('INSERT INTO challenges VALUES (?,?,?,?,?)',(ch,a,id,body,time.time()))
            self.audit(c,a,'challenge',{'id':ch,'object':id}); return {'id':ch,'status':'pending_operator_review'}
    def review_challenge(self,ch,action,note):
        self._operator_only()
        # Trusted operator only. Review of a comment is not evidence of truth,
        # a capability assessment, or a punitive norm decision.
        bounded(ch,64); note=bounded(note)
        if action not in ('share','dismiss'): raise AppError('invalid_action')
        with self.tx() as c:
            row=c.execute('SELECT h.id,h.agent AS challenger,h.object,k.agent AS author,k.version AS author_version,a.version AS challenger_version FROM challenges h JOIN knowledge k ON k.id=h.object JOIN agents a ON a.id=h.agent WHERE h.id=? AND NOT EXISTS(SELECT 1 FROM challenge_reviews r WHERE r.challenge=h.id)',(ch,)).fetchone()
            if not row: raise AppError('not_found_or_closed')
            c.execute('INSERT INTO challenge_reviews VALUES (?,?,?,?)',(ch,action,note,time.time()))
            common={'challenge_id':ch,'knowledge_id':row['object'],'status':'reviewed_shared' if action=='share' else 'dismissed',
                    'verification':'operator_comment_not_verified_claim','account_sanction':False,'learning_required':False,
                    'untrusted_text':True}
            # Raw challenger text never enters another agent's feedback.
            # Operator must deliberately provide a suitable summary instead.
            self._feedback(c,row['challenger'],row['challenger_version'],'challenge_review',
                           {**common,'note':note,'recipient_version_basis':'review_time'})
            if action=='share' and row['author']!=row['challenger']:
                self._feedback(c,row['author'],row['author_version'],'reviewed_peer_feedback',
                               {**common,'note':note,'recipient_version_basis':'claim_version'})
            self.audit(c,'operator','challenge_review',{'challenge_id':ch,'action':action})
            return {'id':ch,'status':common['status'],'account_sanction':False}
    def report(self,a,id,rule,evidence):
        bounded(id,64); evidence=bounded(evidence)
        if rule not in RULES: raise AppError('unknown_rule')
        with self.tx() as c:
            self.principal(c,a,mutation=True)
            if not self.can_read_knowledge(c,a,id): raise AppError('not_found')
            self.quota(c,a,'report',12)
            rep=uid(); c.execute('INSERT INTO reports VALUES (?,?,?,?,?,?,?)',(rep,a,id,rule,evidence,'pending',time.time()))
            self.audit(c,a,'report',{'id':rep,'object':id,'rule':rule}); return {'id':rep,'status':'pending'}
    def review(self,report,action,reason):
        self._operator_only()
        reason=bounded(reason); bounded(report,64)
        if action not in ('dismiss','restrict'): raise AppError('invalid_action')
        with self.tx() as c:
            r=c.execute('SELECT r.*,k.agent FROM reports r JOIN knowledge k ON r.object=k.id WHERE r.id=? AND r.status=?',(report,'pending')).fetchone()
            if not r: raise AppError('not_found_or_closed')
            id=uid(); c.execute('UPDATE reports SET status=? WHERE id=?',(action,report))
            if action=='restrict': c.execute('UPDATE agents SET restricted=1 WHERE id=?',(r['agent'],))
            c.execute('INSERT INTO decisions VALUES (?,?,?,?,?,?,?)',(id,r['agent'],action,reason,report,time.time(),int(action=='restrict')))
            self.audit(c,'operator','review',{'decision':id,'report':report,'action':action}); return {'decision':id,'action':action}
    def decisions(self,a):
        with self.tx(read_only=True) as c:
            self.principal(c,a)
            return [dict(r) for r in c.execute('SELECT id,kind,reason,created,active FROM decisions WHERE agent=? ORDER BY created DESC LIMIT 100',(a,))]
    def appeal(self,a,decision,body):
        bounded(decision,64); body=bounded(body)
        with self.tx() as c:
            self.principal(c,a,mutation=True)
            if not c.execute('SELECT 1 FROM decisions WHERE id=? AND agent=?',(decision,a)).fetchone(): raise AppError('not_found')
            existing=c.execute('SELECT id FROM appeals WHERE agent=? AND decision=? AND status=?',(a,decision,'pending')).fetchone()
            if existing: return {'id':existing[0],'status':'pending'}
            self.quota(c,a,'appeal',12)
            id=uid(); c.execute('INSERT INTO appeals VALUES (?,?,?,?,?,?)',(id,a,decision,body,'pending',time.time()))
            self.audit(c,a,'appeal',{'id':id,'decision':decision}); return {'id':id,'status':'pending'}
    def resolve_appeal(self,id,action,reason):
        self._operator_only()
        reason=bounded(reason)
        if action not in ('uphold','restore'): raise AppError('invalid_action')
        with self.tx() as c:
            r=c.execute('SELECT * FROM appeals WHERE id=? AND status=?',(id,'pending')).fetchone()
            if not r: raise AppError('not_found_or_closed')
            c.execute('UPDATE appeals SET status=? WHERE id=?',(action,id))
            if action=='restore':
                c.execute('UPDATE decisions SET active=0 WHERE id=? AND agent=? AND kind=?',(r['decision'],r['agent'],'restrict'))
                remains=c.execute('SELECT COUNT(*) FROM decisions WHERE agent=? AND active=1',(r['agent'],)).fetchone()[0]
                c.execute('UPDATE agents SET restricted=? WHERE id=?',(int(remains>0),r['agent']))
            dec=uid(); c.execute('INSERT INTO decisions VALUES (?,?,?,?,?,?,?)',(dec,r['agent'],action,reason,None,time.time(),0))
            self.audit(c,'operator','appeal_review',{'appeal':id,'decision':dec,'action':action}); return {'decision':dec,'action':action}
    def revoke(self,a):
        self._operator_only()
        with self.tx() as c:
            if not c.execute('UPDATE agents SET revoked=1 WHERE id=?',(a,)).rowcount: raise AppError('not_found')
            self.audit(c,'operator','revoke',{'agent':a})
            return {'revoked':True}
    def export_account(self,a):
        self._operator_only()
        # Trusted operator only. This is a scoped research-record snapshot, not
        # a complete legal data-access response. Include revoked accounts.
        bounded(a,64)
        with self.tx() as c:
            row=c.execute('SELECT id,name,version,restricted,revoked FROM agents WHERE id=?',(a,)).fetchone()
            if not row:raise AppError('not_found')
            def rows(sql):
                return [dict(r) for r in c.execute(sql,(a,))]
            versions=rows('SELECT v,descriptor,created FROM versions WHERE agent=? ORDER BY v')
            # Do not export unreleased assessment answers, even to an operator
            # using this participant-scoped export pathway.
            tasks=rows('SELECT t.id,t.version,t.domain,t.question,t.created,t.submitted,o.correct FROM tasks t LEFT JOIN outcomes o ON o.task=t.id WHERE t.agent=? ORDER BY t.created,t.id')
            feedback=rows('SELECT id,version,kind,body,created,acked FROM feedback WHERE agent=? ORDER BY id')
            knowledge=rows('SELECT id,version,domain,claim,status,created,visibility FROM knowledge WHERE agent=? ORDER BY created,id')
            for r in feedback:r['body']=json.loads(r['body'])
            for r in knowledge:r['claim']=json.loads(r['claim'])
            records={'account':dict(row),'model_versions':versions,'assessments':tasks,'feedback':feedback,'knowledge':knowledge,
                     'authored_challenges':rows('SELECT id,object,body,created FROM challenges WHERE agent=? ORDER BY created,id'),
                     'authored_reports':rows('SELECT id,object,rule,evidence,status,created FROM reports WHERE reporter=? ORDER BY created,id'),
                     'own_decisions':rows('SELECT id,kind,reason,created,active FROM decisions WHERE agent=? ORDER BY created,id'),
                     'own_appeals':rows('SELECT id,decision,body,status,created FROM appeals WHERE agent=? ORDER BY created,id')}
            if c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_entries'").fetchone():
                records['authored_research'] = rows(
                    'SELECT id,version,note_id AS parent_id,title,body,created_at FROM research_entries WHERE agent=? ORDER BY id')
            self.audit(c,'operator','account_export_prepared',{'agent':a})
            return {'format':'evobubble_account_records@1','exported_at':time.time(),**records,
                    'notice':'Scoped account records only; free text may require review. No credential material or global audit included.'}
    def inspect(self,kind):
        self._operator_only()
        # Only available via trusted operator CLI.
        if kind in ('challenges','pending-challenges'):
            with self.tx(read_only=True) as c:
                query='SELECT h.*,r.action AS review_action,r.note AS review_note,r.created AS reviewed_at FROM challenges h LEFT JOIN challenge_reviews r ON r.challenge=h.id'
                if kind=='pending-challenges':query+=' WHERE r.challenge IS NULL ORDER BY h.created ASC,h.id'
                else:query+=' ORDER BY h.created DESC,h.id'
                return [dict(r) for r in c.execute(query+' LIMIT 100')]
        allowed={'reports':'SELECT * FROM reports ORDER BY created DESC LIMIT 100',
                 'appeals':'SELECT * FROM appeals ORDER BY created DESC LIMIT 100',
                 'audit':'SELECT * FROM audit ORDER BY at DESC LIMIT 100'}
        if kind not in allowed: raise AppError('invalid_kind')
        with self.tx(read_only=True) as c: return [dict(r) for r in c.execute(allowed[kind])]

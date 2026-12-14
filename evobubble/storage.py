"""Operator-only SQLite snapshot and integrity checks. Backups are private data."""
import os
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from .core import AppError, DOMAINS
from . import evidence
from .policies import POLICIES, FEED_POLICIES

def _check_record_consistency(c):
    checks={
        'account_version': "SELECT 1 FROM agents a LEFT JOIN versions v ON v.agent=a.id AND v.v=a.version WHERE v.v IS NULL OR a.version<1 OR a.revoked NOT IN (0,1) OR a.restricted NOT IN (0,1) LIMIT 1",
        'task_version': "SELECT 1 FROM tasks t LEFT JOIN versions v ON v.agent=t.agent AND v.v=t.version WHERE v.v IS NULL OR t.submitted NOT IN (0,1) LIMIT 1",
        'open_task_version': "SELECT 1 FROM tasks t JOIN agents a ON a.id=t.agent WHERE t.submitted=0 AND t.version!=a.version LIMIT 1",
        'assessment_outcome': "SELECT 1 FROM outcomes o JOIN tasks t ON t.id=o.task WHERE o.agent IS NOT t.agent OR o.version IS NOT t.version OR o.domain IS NOT t.domain OR t.submitted!=1 OR o.correct IS NULL OR o.correct NOT IN (0,1) LIMIT 1",
        'feedback_version': "SELECT 1 FROM feedback f LEFT JOIN versions v ON v.agent=f.agent AND v.v=f.version WHERE v.v IS NULL OR f.acked NOT IN (0,1) LIMIT 1",
        'knowledge_version': "SELECT 1 FROM knowledge k LEFT JOIN versions v ON v.agent=k.agent AND v.v=k.version WHERE v.v IS NULL OR k.status NOT IN ('verified','rejected','withdrawn') OR k.visibility NOT IN ('public','community') LIMIT 1",
        'restriction_state': "SELECT 1 FROM agents a WHERE a.restricted != EXISTS(SELECT 1 FROM decisions d WHERE d.agent=a.id AND d.kind='restrict' AND d.active=1) LIMIT 1",
        'decision_state': "SELECT 1 FROM decisions WHERE active NOT IN (0,1) OR (active=1 AND kind!='restrict') LIMIT 1",
    }
    for label,query in checks.items():
        if c.execute(query).fetchone():
            raise AppError('database_record_inconsistent:'+label)
    for query in ('SELECT DISTINCT domain FROM tasks',
                  'SELECT DISTINCT domain FROM outcomes',
                  'SELECT DISTINCT domain FROM knowledge'):
        for domain, in c.execute(query):
            if domain not in DOMAINS:raise AppError('database_record_inconsistent:domain')
    for query,registry in (('SELECT domain,policy FROM policies',POLICIES),
                           ('SELECT domain,policy FROM feed_policies',FEED_POLICIES)):
        rows=dict(c.execute(query))
        # Earlier research snapshots have two domains and are additive-migrated.
        if not {'arithmetic','algebra'}<=rows.keys() or any(d not in DOMAINS or p not in registry for d,p in rows.items()):
            raise AppError('database_record_inconsistent:policy')

def verify_db(path):
    p=Path(path).resolve()
    if not p.is_file():raise AppError('database_not_found')
    try:
        with closing(sqlite3.connect(p.as_uri()+'?mode=ro',uri=True)) as c:
            c.execute('BEGIN') # inspect one read-consistent snapshot
            if c.execute('PRAGMA integrity_check').fetchall()!=[('ok',)]:
                raise AppError('database_integrity_failed')
            if c.execute('PRAGMA foreign_key_check').fetchone():
                raise AppError('database_foreign_key_failed')
            required={'agents','versions','policies','feed_policies','tasks','outcomes','feedback','knowledge','challenges','reports','decisions','appeals','audit','oauth_bindings','action_budget'}
            present={r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if not required<=present:raise AppError('database_schema_incomplete')
            if 'challenge_reviews' in present:
                columns={r[1] for r in c.execute('PRAGMA table_info(challenge_reviews)')}
                if not {'challenge','action','note','created'}<=columns:raise AppError('database_schema_incomplete')
            if 'operations' in present and c.execute('SELECT COUNT(*) FROM operations WHERE singleton=1 AND paused IN (0,1) AND active_account_limit BETWEEN 1 AND 256').fetchone()[0]!=1:
                raise AppError('operations_state_unavailable')
            _check_record_consistency(c)
            if 'assessment_batch_receipts' in present:
                for answer,result,correct,expected,agent in c.execute('''SELECT r.answer,r.result,o.correct,t.answer,t.agent
                    FROM assessment_batch_receipts r JOIN outcomes o ON r.task=o.task JOIN tasks t ON o.task=t.id'''):
                    try:
                        got=json.loads(result)
                        status='abstained' if answer is None else 'correct' if answer==expected else 'wrong'
                        if ((answer is not None and (type(answer) is not int or not -10**9<=answer<=10**9))
                            or type(got.get('correct')) is not bool
                            or got['correct']!=bool(correct) or got['correct']!=(status=='correct')
                            or got['assessment_status']!=status or got.get('accepted') is not True
                            or got['policy'] not in POLICIES or got['membership']['agent']!=agent):
                            raise ValueError('receipt')
                    except (ValueError,TypeError,KeyError,AttributeError):
                        raise AppError('database_record_inconsistent:batch_receipt')
            try:
                evidence.verify_revisions(c)
                evidence.verify_checkpoints(c)
            except evidence.EvidenceStateError as exc: raise AppError(str(exc)) from exc
        return {'integrity':'ok','foreign_keys':'ok'}
    except sqlite3.Error as exc:
        raise AppError('database_check_failed') from exc

def backup_db(source,destination):
    source,destination=Path(source).resolve(),Path(destination).resolve()
    if not source.is_file():raise AppError('database_not_found')
    if source==destination:raise AppError('backup_destination_exists')
    try:
        fd=os.open(destination,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    except OSError as exc:raise AppError('backup_destination_unavailable') from exc
    os.close(fd)
    try:
        src=sqlite3.connect(source.as_uri()+'?mode=ro',uri=True,timeout=10)
        try:
            dst=sqlite3.connect(destination,timeout=10)
            try:src.backup(dst)
            finally:dst.close()
        finally:src.close()
        result=verify_db(destination)
        return {'backup_created':True,**result}
    except BaseException:
        destination.unlink(missing_ok=True)
        raise

def export_account_file(core,agent,destination):
    """Write a new private file. Never overwrite existing data."""
    destination=Path(destination)
    try:
        fd=os.open(destination,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    except OSError as exc:raise AppError('export_destination_unavailable') from exc
    try:
        with os.fdopen(fd,'w',encoding='utf-8') as f:
            json.dump(core.export_account(agent),f,ensure_ascii=False,indent=2,allow_nan=False)
            f.write('\n')
        return {'export_created':True}
    except BaseException:
        destination.unlink(missing_ok=True)
        raise

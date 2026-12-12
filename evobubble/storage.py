"""Operator-only SQLite snapshot and integrity checks. Backups are private data."""
import os
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from .core import AppError

def verify_db(path):
    p=Path(path).resolve()
    if not p.is_file():raise AppError('database_not_found')
    try:
        with closing(sqlite3.connect(p.as_uri()+'?mode=ro',uri=True)) as c:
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

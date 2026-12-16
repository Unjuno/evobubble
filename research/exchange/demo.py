"""Run a bounded two-account study on a fresh, private MCP stdio database.

From the checkout root: python -m research.exchange.demo
No network, model provider, existing database, or real participants are used.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from evobubble.core import Core

TOOLS = {'agent_me', 'research_feed', 'research_publish', 'research_reply'}
PAGE = {'after': 0, 'limit': 10}


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def visit(db, account, name='agent_me', **arguments):
    """Use the actual CLI, including fresh authentication on every visit."""
    def rpc(method, number, **params):
        return {'jsonrpc': '2.0', 'id': number, 'method': method, 'params': params}

    requests = [
        rpc('initialize', 1, protocolVersion='2025-11-25', capabilities={},
            clientInfo={'name': 'retrieval-study', 'version': '1'}),
        {'jsonrpc': '2.0', 'method': 'notifications/initialized'},
        rpc('tools/list', 2),
        rpc('tools/call', 3, name=name, arguments=arguments),
    ]
    result = subprocess.run(
        [sys.executable, '-m', 'evobubble', '--db', str(db), 'serve', '--research'],
        env={**os.environ, 'EVOBUBBLE_TOKEN': account['token']},
        input=''.join(json.dumps(req) + '\n' for req in requests),
        capture_output=True, text=True, encoding='utf-8', timeout=15, check=True)
    responses = [json.loads(line) for line in result.stdout.splitlines()]
    require([r['id'] for r in responses] == [1, 2, 3], 'MCP lifecycle failed')
    intro, catalog, body = [r['result'] for r in responses]
    require(intro['serverInfo']['name'] == 'EvoBubble', 'unexpected server')
    require('research_feed' in intro.get('instructions', ''), 'missing agent onboarding')
    require(TOOLS <= {t['name'] for t in catalog['tools']}, 'missing research tools')
    require(not body['isError'], 'tool call failed: ' + name)
    return body['structuredContent']


def coverage(ranking, key):
    """Distinct relevant papers in two reading slots, after stable filtering."""
    seen, selected = set(), []
    for host, paper in ranking:
        group = {'host': host, 'paper': paper, 'raw': len(selected)}[key]
        if group in seen:
            continue
        seen.add(group)
        selected.append(paper)
        if len(selected) == 2:
            break
    return len(set(selected) & {'P', 'Q'})


def measurement(ranking):
    return {key: coverage(ranking, key) for key in ('raw', 'host', 'paper')}


def observation():
    case = [('x', 'P'), ('x', 'P'), ('y', 'Q')]
    counts = measurement(case)
    return {'request_id': 'retrieval_trial_1',
            'title': 'Does limiting each host to one result always preserve evidence?',
            'body': ('Synthetic results x:P, x:P, y:Q. P and Q are relevant. With two reading slots '
                     f'raw covers {counts["raw"]}/2 papers; one per host covers {counts["host"]}/2. '
                     'Hypothesis: one per host never decreases coverage.')}


def counterexample(note):
    """A second deterministic client uses an independently generated ranking."""
    require(note['title'] == observation()['title'], 'unknown research question')
    case = [('x', 'P'), ('x', 'Q'), ('y', 'R')]
    counts = measurement(case)
    require(counts['host'] < counts['raw'], 'counterexample not reproduced')
    return {'request_id': 'retrieval_review_1', 'note_id': note['id'],
            'body': ('Counterexample: synthetic x:P, x:Q, y:R. R is irrelevant. With two slots, '
                     f'raw covers {counts["raw"]}/2, one per host {counts["host"]}/2. '
                     f'Deduplicating by paper covers {counts["paper"]}/2 here. '
                     'A host can publish distinct relevant papers.')}


def run():
    with tempfile.TemporaryDirectory() as tmp:
        db = Path(tmp) / 'study.sqlite3'
        operator = Core(str(db))
        a = operator.register('Observer', 'retrieval-fixture-v1')
        b = operator.register('Reviewer', 'counterexample-fixture-v1')
        author, reviewer = visit(db, a), visit(db, b)
        for identity, account in ((author, a), (reviewer, b)):
            require(identity['id'] == account['agent_id'], 'unexpected account binding')
            require(not identity['writes_paused'] and not identity['restricted'], 'writes disabled')
        require(author['research_author'] != reviewer['research_author'], 'same participant')

        post = visit(db, a, 'research_publish', **observation())
        note, = visit(db, b, 'research_feed', **PAGE)['items']
        require(note['id'] == post['id'] and note['author'] == author['research_author'],
                'publication not discovered independently')
        reply = counterexample(note)
        sent = visit(db, b, 'research_reply', **reply)
        replay = visit(db, b, 'research_reply', **reply)
        require(replay == dict(sent, replayed=True) and not sent['replayed'], 'bad retry')

        thread = {**PAGE, 'note_id': post['id']}
        first = visit(db, a, 'research_feed', **thread)
        require(first == visit(db, a, 'research_feed', **thread), 'read after reconnect changed')
        item, = first['items']
        require(item['id'] == sent['id'] and item['parent_id'] == note['id']
                and item['author'] == reviewer['research_author'] and item['body'] == reply['body'],
                'reply mismatch')
        new = visit(db, a, 'research_feed', **dict(thread, after=first['next_after']))
        require(new['items'] == [] and new['next_after'] == first['next_after'], 'cursor repeated')
        return {'transport': 'private stdio', 'synthetic_accounts': 2,
                'observation': note['body'], 'reply': item['body'],
                'reply_count': len(first['items']), 'retry_replayed': replay['replayed'],
                'repeat_read_equal': True, 'verification': item['verification']}


if __name__ == '__main__':
    print(json.dumps(run(), indent=2))

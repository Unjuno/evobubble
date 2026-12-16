"""Private board: ordinary transport, separate principals, no effect on scoring."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from evobubble.core import AppError, Core
from evobubble.mcp_stdio import Session, catalog
from evobubble.research_exchange import ResearchCore
from evobubble.storage import backup_db
from research.exchange.demo import PAGE, counterexample, observation, run
from test_remote import SocketFixture


class BoardTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = str(Path(tmp.name) / 'board.db')
        self.core = ResearchCore(self.db)
        self.account = self.core.register('Observer', 'fixture')
        self.a = self.account['agent_id']
        self.b = self.core.register('Reviewer', 'fixture')['agent_id']

    def test_stdio_exchange_after_process_restart(self):
        evidence = run()
        self.assertEqual(evidence['reply_count'], 1)
        self.assertTrue(evidence['retry_replayed'] and evidence['repeat_read_equal'])
        self.assertEqual(evidence['verification'], 'unverified_research_note')

    def test_opt_in_scoped_export_and_snapshot(self):
        base = Core(self.db)
        self.assertEqual(len(catalog(base, self.a)), 20)
        self.assertEqual(len(catalog(self.core, self.a)), 23)
        before = self.core.me(self.a)
        self.core.research_publish(self.a, **observation())
        note, = self.core.research_feed(self.b, **PAGE)['items']
        reply = counterexample(note)
        self.core.research_reply(self.b, **reply)
        self.assertEqual(self.core.me(self.a), before)
        self.assertEqual(self.core.feedback(self.a)['items'], [])
        self.assertEqual(self.core.feed(self.a, 'optimization')['items'], [])
        self.assertNotIn(self.a, json.dumps(note))
        self.assertNotIn('request_id', note)
        self.assertEqual(note['author'], before['research_author'])
        own, = base.export_account(self.a)['authored_research']
        self.assertEqual(own['body'], observation()['body'])
        self.assertNotIn('request_id', own)
        snapshot = self.db + '.snapshot'
        self.assertTrue(backup_db(self.db, snapshot)['backup_created'])
        restored = ResearchCore(snapshot)
        thread = restored.research_feed(self.a, note_id=note['id'], **PAGE)
        self.assertEqual(thread['items'][0]['body'], reply['body'])

    def test_duplicate_race_and_version_change(self):
        def submit(_):
            return self.core.research_publish(self.a, **observation())
        with ThreadPoolExecutor(max_workers=4) as pool:
            receipts = list(pool.map(submit, range(8)))
        self.assertEqual(len({r['id'] for r in receipts}), 1)
        self.assertEqual(sum(not r['replayed'] for r in receipts), 1)
        self.core.update_version(self.a, 'new-version')
        self.assertTrue(submit(None)['replayed'])
        self.assertEqual(self.core.export_account(self.a)['authored_research'][0]['version'], 1)
        with self.assertRaisesRegex(AppError, 'request_conflict'):
            self.core.research_publish(self.a, **dict(observation(), body='different'))
        self.assertFalse(self.core.research_publish(self.b, **observation())['replayed'])

    def test_rolling_quota_pagination_and_retry_at_limit(self):
        with patch('evobubble.research_exchange.time.time', return_value=86401):
            for n in range(24):
                self.core.research_publish(self.a, f'request_{n}', 'Observation', str(n))
        with patch('evobubble.research_exchange.time.time', return_value=172801):
            with self.assertRaisesRegex(AppError, 'research_quota_or_capacity'):
                self.core.research_publish(self.a, **observation())
            self.assertTrue(self.core.research_publish(self.a, 'request_0', 'Observation', '0')['replayed'])
        with patch('evobubble.research_exchange.time.time', return_value=172802):
            self.core.research_publish(self.a, **observation())
        results, cursor = [], 0
        for _ in range(3):
            page = self.core.research_feed(self.b, cursor, 10)
            results.extend(item['id'] for item in page['items'])
            cursor = page['next_after']
        self.assertEqual(results, list(range(1, 26)))

    def test_input_bounds_and_thread_identity(self):
        for body in ('', ' trim', 'trim\ufeff', 'x\x7f', 'x\ud800', '🔎' * 401):
            with self.assertRaisesRegex(AppError, 'invalid_arguments'):
                self.core.research_publish(self.a, 'request_0', 'Study', body)
        note = self.core.research_publish(self.a, 'request_0', '🔎' * 50, '🔎' * 400)
        item = self.core.research_reply(self.b, 'request_0', note['id'], '測定結果')
        with self.assertRaisesRegex(AppError, 'note_not_found'):
            self.core.research_reply(self.a, 'request_1', item['id'], 'nested')
        for cursor in (-1, True, 2**53):
            with self.assertRaisesRegex(AppError, 'invalid_arguments'):
                self.core.research_feed(self.a, cursor, 1)

    def test_operator_controls_and_authenticated_dispatch(self):
        c = self.core
        session = Session(c, self.a, self.account['token'])
        session.state = 'ready'
        c.set_write_pause(True, 'fixture')
        with self.assertRaisesRegex(AppError, 'writes_paused'):
            c.research_publish(self.a, **observation())
        self.assertEqual(c.research_feed(self.a, **PAGE)['items'], [])
        c.set_write_pause(False, 'fixture')
        with c.tx() as db:
            db.execute('UPDATE agents SET restricted=1 WHERE id=?', (self.b,))
        with self.assertRaisesRegex(AppError, 'restricted'):
            c.research_publish(self.b, **observation())
        c.rotate_token(self.a)
        for name, args in [('research_publish', observation()), ('research_feed', PAGE),
                           ('research_reply', dict(note_id=1, request_id='request_0', body='reply'))]:
            msg = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                   'params': {'name': name, 'arguments': args}}
            result = session.handle(msg)['result']
            self.assertTrue(result['isError'])
            self.assertEqual(result['content'][0]['text'], 'unauthorized')


@unittest.skipUnless(importlib.util.find_spec('mcp'), 'official MCP SDK unavailable')
class BoardSocketTests(SocketFixture):
    def make_app(self):
        from evobubble.remote import build_http_app
        return build_http_app(ResearchCore(self.core.path))

    def test_authenticated_http_exchange(self):
        import httpx2
        from mcp import Client
        from mcp.client.streamable_http import streamable_http_client

        @asynccontextmanager
        async def connect(account):
            headers = {'Authorization': 'Bearer ' + account['token']}
            async with httpx2.AsyncClient(headers=headers, trust_env=False, timeout=8) as http:
                async with Client(streamable_http_client(self.url, http_client=http),
                                  cache=None, read_timeout_seconds=8) as client:
                    names = {tool.name for tool in (await client.list_tools()).tools}
                    self.assertEqual(len(names), 23)

                    async def call(name, **args):
                        result = await client.call_tool(name, args)
                        self.assertFalse(result.is_error, name)
                        return result.structured_content

                    self.assertEqual((await call('agent_me'))['id'], account['agent_id'])
                    yield call

        async def exchange():
            async with connect(self.a) as author, connect(self.b) as reviewer:
                post = await author('research_publish', **observation())
                note, = (await reviewer('research_feed', **PAGE))['items']
                self.assertEqual(note['id'], post['id'])
                reply = counterexample(note)
                sent = await reviewer('research_reply', **reply)
                self.assertEqual(await reviewer('research_reply', **reply), dict(sent, replayed=True))
                thread = dict(PAGE, note_id=post['id'])
                first = await author('research_feed', **thread)
            async with connect(self.a) as read_again:
                self.assertEqual(await read_again('research_feed', **thread), first)
                item, = first['items']
                self.assertNotEqual(item['author'], note['author'])
                self.assertEqual(item['body'], reply['body'])
                self.assertEqual(item['parent_id'], note['id'])
                self.assertTrue(item['untrusted_text'])

        asyncio.run(exchange())

import contextlib
from datetime import datetime, timezone
from decimal import Decimal
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
import unittest.mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import build  # noqa: E402
import evaluate as ev  # noqa: E402
import harvest  # noqa: E402
import rules  # noqa: E402
from shape import shape  # noqa: E402

KEY = 'sk-test-not-a-real-key-1234567890'
T0 = datetime(2026, 12, 1, tzinfo=timezone.utc)


def ts(minutes):
    return T0.replace(minute=minutes)


class Rules(unittest.TestCase):
    def test_families_and_verdicts(self):
        cases = {
            'actions.deploy-prod.allow=false from global (source X)': 'user',
            'branch `main` is not in actions.push.branches ["dev"] from global (source X)': 'user',
            '--branch is required for this action': 'agent',
            'commit `abc1234` is not HEAD; no passing full-suite record for abc: bun test': 'agent',
            'unpushed commits with no ticket, or a ticket on no LAT ledger in this repo: '
            'abc "fix: x" (no ticket); def "feat: y" (#3)': 'gray',
            'something nobody has seen': 'gray',
        }
        for reason, verdict in cases.items():
            with self.subTest(reason=reason):
                self.assertEqual(rules.episode_rule([reason]), verdict)

    def test_a_user_reason_wins_over_agent_fixes(self):
        self.assertEqual(rules.episode_rule(
            ['--branch is required for this action; actions.deploy-prod.allow=false from x']),
            'user')


class Harvest(unittest.TestCase):
    def test_reads_text_and_json_verdicts(self):
        text = ('ask push dev abc — reasons: --branch is required for this action\n'
                'Fix: run it again\n')
        [v] = harvest.verdicts(text)
        self.assertEqual((v['verdict'], v['action'], v['target']), ('ask', 'push', 'dev abc'))
        self.assertEqual(v['fixes'], ['run it again'])
        self.assertEqual(v['kinds'], ['error'])
        [j] = harvest.verdicts(json.dumps({'verdict': 'ask', 'action': 'merge', 'target': '',
                                           'reasons': ['x'], 'reason_kinds': ['condition']}))
        self.assertEqual(j['kinds'], ['condition'])
        [r] = harvest.verdicts('lat-preauth: check did not allow push, so the command was not '
                               'run: ask push dev — reasons: no layer sets actions.push.allow')
        self.assertEqual(r['action'], 'push')

    def test_reads_a_claude_transcript(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl'
            lines = [
                {'timestamp': '2026-12-01T00:00:00Z', 'message': {'content': [
                    {'type': 'tool_use', 'id': 't1', 'name': 'Bash',
                     'input': {'command': 'uv run python lat-preauth.py check --action push'}}]}},
                {'timestamp': '2026-12-01T00:00:01Z', 'message': {'content': [
                    {'type': 'tool_result', 'tool_use_id': 't1',
                     'content': 'ask push — reasons: --branch is required for this action'}]}},
            ]
            path.write_text(''.join(json.dumps(line) + '\n' for line in lines))
            [event] = harvest.events_from([path])
        self.assertEqual(event['session'], 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
        self.assertEqual((event['verdict'], event['sub']), ('ask', 'check'))

    def event(self, minute, verdict, action='push', reasons=('r',), sub='check', session='s'):
        return dict(session=session, client='claude', at=ts(minute), sub=sub, branch='dev',
                    question=None, verdict=verdict, action=action, target='dev',
                    reasons=list(reasons) if verdict == 'ask' else [], kinds=[], fixes=[])

    def test_an_allow_after_asks_is_the_agent_s_fix(self):
        events = [self.event(1, 'ask'), self.event(2, 'ask'), self.event(5, 'allow')]
        [ep] = harvest.episodes(events, [], [])
        self.assertEqual((ep['outcome'], ep['checks']), ('agent', 2))

    def test_a_decision_answered_after_the_ask_is_the_user_s(self):
        decision = dict(id='p/D1', session='s', action='push', from_preauth=True,
                        answered=ts(30), choice='A', recommended='A', status='approved')
        [ep] = harvest.episodes([self.event(1, 'ask'), self.event(40, 'allow')], [decision], [])
        self.assertEqual(ep['outcome'], 'user')
        self.assertEqual(ep['user_evidence']['choice'], 'A')

    def test_a_manual_record_resolves_its_decision(self):
        decision = dict(id='p/D7', session='other', action='push', from_preauth=True,
                        answered=None, choice='B', recommended='A', status='approved')
        manual = dict(session='s', action='push', at=ts(10), question='D7')
        [ep] = harvest.episodes([self.event(1, 'ask')], [decision], [manual])
        self.assertEqual((ep['outcome'], ep['user_evidence']['choice']), ('user', 'B'))

    def test_nothing_after_the_ask_is_open(self):
        [ep] = harvest.episodes([self.event(1, 'ask')], [], [])
        self.assertEqual(ep['outcome'], 'open')

    def test_reads_decision_records(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'proj' / '.lat'
            (root / 'decisions').mkdir(parents=True)
            (root / 'decisions' / 'D1.md').write_text(
                '# D1 push?\n\n- status: approved\n- advisor: exempt preauth-ask\n'
                '- preauth: ask push dev abc — reasons: x\n- session: s\n'
                '- options: A 推送（建議） / B 先不推送\n\n'
                '## 答覆（r1，面板，2026-12-01T08:00:00+08:00）\n\n- 答覆：A. 推送\n')
            [d] = harvest.decisions(root)
        self.assertEqual((d['id'], d['action'], d['choice'], d['recommended']),
                         ('proj/D1', 'push', 'A', 'A'))
        self.assertEqual(d['answered'], datetime(2026, 12, 1, tzinfo=timezone.utc))


class Redaction(unittest.TestCase):
    def test_redact_drops_private_detail(self):
        text = ('unpushed commits with no ticket: 0123456789ab "fix(secret-proj): keep the key" '
                '(ouob-tw/work#12) in /home/someone/MyProj/x.py, mail a@b.example, '
                'agent zubaka-r1-mesazo, MYPROJ_DB_URL=1, token abcdefghij0123456789xyz')
        out = build.redact(text, private={'myproj'})
        for leaked in ('0123456789ab', 'secret-proj', 'keep the key', 'ouob-tw', '/home',
                       'a@b.example', 'zubaka', 'MYPROJ', 'abcdefghij0123456789xyz'):
            self.assertNotIn(leaked, out)
        self.assertIn('"fix: <subject>"', out)

    def test_shape_keeps_only_structure(self):
        cmd = ("cd /home/u/Proj && grep -rn 'my private words' .env | head -5; "
               "cat > a.txt <<EOF\nhello $(whoami)\nEOF")
        out = shape(cmd)
        self.assertIn('<secret-file>', out)
        self.assertIn('<<HEREDOC(unquoted, body has substitutions)', out)
        self.assertNotIn('private', out)
        self.assertNotIn('Proj', out)
        self.assertNotIn('whoami', out)

    def test_shape_marks_a_cut_heredoc(self):
        self.assertIn('HEREDOC(quoted)', shape("cat > x <<'PY'\nimport os"))


class Labels(unittest.TestCase):
    def ep(self, reasons, outcome, evidence=None):
        return dict(id='ep1', first_at='2026-12-01T00:00:00+00:00', action='push', branch='dev',
                    target='dev', reasons=reasons, fixes=[], outcome=outcome,
                    user_evidence=evidence)

    def test_labels(self):
        gray = ['unpushed commits with no ticket, or a ticket on no LAT ledger in this repo: x']
        self.assertEqual(build.label(self.ep(['x.allow=false from global'], 'open')),
                         ('user', 'mandatory'))
        self.assertEqual(build.label(self.ep(gray, 'agent'))[0], 'auto')
        same = dict(linked=True, choice='A', recommended='A')
        self.assertEqual(build.label(self.ep(gray, 'user', same))[0], 'auto')
        other = dict(linked=True, choice='B', recommended='A')
        self.assertEqual(build.label(self.ep(gray, 'user', other))[0], 'user')
        self.assertIsNone(build.label(self.ep(gray, 'open'))[0])
        self.assertIsNone(build.label(self.ep(gray, 'user', dict(linked=False)))[0])

    def test_rows_offer_both_choices_and_name_the_gold_one(self):
        gray = ['unpushed commits with no ticket, or a ticket on no LAT ledger in this repo: x']
        rows, _ = build.build([self.ep(gray, 'agent')])
        [row] = rows
        self.assertEqual(set(row['criteria']), set(build.CHOICES))
        self.assertEqual(row['gold'], 'agent_can_fix')
        self.assertEqual(row['split'], 'test')  # a lone row is never used for tuning

    def test_the_snapshot_keeps_the_shuffled_option_order(self):
        gray = ['unpushed commits with no ticket, or a ticket on no LAT ledger in this repo: x']
        eps = [dict(self.ep(gray, 'agent'), id=f'ep{i}') for i in range(12)]
        rows, _ = build.build(eps)
        firsts = {list(json.loads(line)['criteria'])[0]
                  for line in build.dump(rows).splitlines()}
        self.assertEqual(firsts, set(build.CHOICES))


class Fake(BaseHTTPRequestHandler):
    replies = []
    seen = []

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        Fake.seen.append((self.path, self.headers.get('Authorization'), body))
        status, reply = Fake.replies.pop(0) if Fake.replies else (200, None)
        if reply is None:
            names = list(body['questions']['q']['criteria'])
            reply = {'model': 'jev-1.16.0', 'usage': {'input_tokens': 100, 'output_tokens': 3},
                     'answers': {'q': {'type': 'choice', 'choice': names[0], 'confidence': 0.9,
                                       'probabilities': {n: (0.95 if i == 0 else 0.05)
                                                         for i, n in enumerate(names)}}}}
        data = json.dumps(reply).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


class Evaluate(unittest.TestCase):
    def setUp(self):
        self.server = HTTPServer(('127.0.0.1', 0), Fake)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f'http://127.0.0.1:{self.server.server_port}/v1/systemone'
        Fake.replies, Fake.seen = [], []
        self.tmp = tempfile.TemporaryDirectory()
        gray = ['unpushed commits with no ticket, or a ticket on no LAT ledger in this repo: x']
        eps = [dict(id=f'ep{i}', first_at=f'2026-12-0{i + 1}T00:00:00+00:00', action='push',
                    branch='dev', target='dev', reasons=gray if i % 2 else ['a.allow=false from g'],
                    fixes=[], outcome='agent', user_evidence=None) for i in range(5)]
        rows, _ = build.build(eps)
        self.snapshot = Path(self.tmp.name) / 'snapshot.jsonl'
        data = build.dump(rows)
        self.snapshot.write_text(data)
        self.digest = hashlib.sha256(data.encode()).hexdigest()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def run_eval(self, *extra, provider='jev', cap='0.01', calls='10', url=None):
        out, err = io.StringIO(), io.StringIO()
        argv = [str(self.snapshot), '--reviewed-sha256', self.digest, '--provider', provider,
                '--cap', cap, '--max-calls', calls, '--base-url', url or self.url, *extra]
        env = {'TYPESAFE_API_KEY': KEY, 'CPA_API_KEY': KEY, 'PERPLEXITY_API_KEY': KEY,
               'OPENROUTER_API_KEY': KEY}
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), \
                unittest.mock.patch.dict('os.environ', env):
            code = ev.main(argv)
        return code, out.getvalue() + err.getvalue()

    def journal(self):
        return [json.loads(line) for line in
                self.snapshot.with_name('journal.jsonl').read_text().splitlines()]

    def test_runs_every_row_once_and_resumes(self):
        code, out = self.run_eval()
        self.assertEqual(code, 0)
        self.assertEqual(len(Fake.seen), 5)
        path, auth, body = Fake.seen[0]
        self.assertEqual((path, auth), ('/v1/systemone', 'Bearer ' + KEY))
        self.assertEqual(body['questions']['q']['type'], 'choice')
        self.assertNotIn(KEY, out)
        cost = Decimal(self.journal()[3]['cost'])
        self.assertEqual(cost, 100 * Decimal('0.042') / 1_000_000)
        self.run_eval()
        self.assertEqual(len(Fake.seen), 5)  # nothing left to call

    def test_stops_at_the_call_limit_and_the_cap(self):
        self.run_eval(calls='2')
        self.assertEqual(len(Fake.seen), 2)
        _, out = self.run_eval(cap='0.000001')
        self.assertIn('pass the cap', out)
        self.assertEqual(len(Fake.seen), 2)

    def test_refuses_a_changed_snapshot_or_a_large_cap(self):
        self.snapshot.write_text(self.snapshot.read_text() + '\n')
        code, out = self.run_eval()
        self.assertEqual(code, 1)
        self.assertIn('reviewed digest', out)
        self.snapshot.write_text(self.snapshot.read_text()[:-1])
        code, out = self.run_eval(cap='6')
        self.assertEqual((code, len(Fake.seen)), (1, 0))

    def test_overload_stops_without_charge_and_resumes(self):
        Fake.replies = [(529, {'detail': 'overloaded'})]
        self.run_eval()
        self.assertEqual(len(Fake.seen), 1)
        self.assertEqual(self.journal()[-1]['cost'], '0')
        self.run_eval()
        self.assertEqual(len(Fake.seen), 6)

    def test_an_unknown_failure_leaves_the_call_open_and_blocks_later_runs(self):
        Fake.replies = [(500, {'detail': 'boom'})]
        self.run_eval()
        self.assertEqual(self.journal()[-1]['kind'], 'call')
        code, out = self.run_eval()
        self.assertEqual(code, 1)
        self.assertIn('unsettled call', out)
        self.assertEqual(len(Fake.seen), 1)

    def test_missing_usage_leaves_the_call_open(self):
        Fake.replies = [(200, {'answers': {'q': {'choice': 'agent_can_fix'}}})]
        _, out = self.run_eval()
        self.assertIn('usage missing', out)
        self.assertEqual(self.journal()[-1]['kind'], 'call')

    def test_chat_judge_and_summary(self):
        names = list(json.loads(self.snapshot.read_text().splitlines()[0])['criteria'])
        content = json.dumps({'choice': 'user_must_decide',
                              'probabilities': {'user_must_decide': 0.8, 'agent_can_fix': 0.2}})
        Fake.replies = [(200, {'choices': [{'message': {'content': content}}],
                               'usage': {'prompt_tokens': 50, 'completion_tokens': 9}})] * 5
        code, _ = self.run_eval(provider='cpa', url=self.url.replace('systemone', 'chat'))
        self.assertEqual(code, 0)
        self.assertEqual(Fake.seen[0][2]['messages'][0]['role'], 'system')
        self.assertTrue(set(names) <= set(json.loads(Fake.seen[0][2]['messages'][1]['content'])
                                         ['options']))
        out = io.StringIO()
        ev.summarize(self.snapshot, out)
        text = out.getvalue()
        self.assertIn('## cpa: 5 answers', text)
        self.assertIn('preauth rule=user: 3/3 right', text)

    def test_router_is_charged_its_reported_cost_and_pinned(self):
        def chat(cost):
            return (200, {'model': 'some/model', 'provider': 'X', 'choices': [{'message': {
                'content': '```json\n{"choice": "agent_can_fix", "probabilities": '
                           '{"agent_can_fix": 0.8, "user_must_decide": 0.2}}\n```'}}],
                'usage': {'prompt_tokens': 50, 'completion_tokens': 9, 'cost': cost}})
        Fake.replies = [chat(0.002), chat(0.003), chat(0.5)]
        url = self.url.replace('systemone', 'chat')
        code, out = self.run_eval(provider='openrouter', cap='1', url=url)
        self.assertIn('above the reservation', out)
        results = [e for e in self.journal() if e['kind'] == 'result']
        self.assertEqual([r['cost'] for r in results], ['0.002', '0.003'])
        self.assertEqual(results[0]['choice'], 'agent_can_fix')
        self.assertEqual(self.journal()[-1]['kind'], 'call')  # the over-cost call stays open
        configs = [e for e in self.journal() if e['kind'] == 'config']
        self.assertEqual([c['provider'] for c in configs], ['openrouter'])

    def test_router_stops_before_its_reservation_passes_the_cap(self):
        code, out = self.run_eval(provider='openrouter', cap='0.05',
                                  url=self.url.replace('systemone', 'chat'))
        self.assertIn('would pass the cap', out)
        self.assertEqual(Fake.seen, [])

    def test_openrouter_decisions_use_reported_cost_and_settle_failures_at_zero(self):
        def answer(cost):
            return (200, {'model': 'typesafe/jev-1.16', 'provider': 'TypeSafe',
                          'answers': {'q': {'type': 'choice', 'choice': 'agent_can_fix',
                                            'confidence': 0.97,
                                            'probabilities': {'agent_can_fix': 0.97,
                                                              'user_must_decide': 0.03}}},
                          'usage': {'input_tokens': 300, 'output_tokens': 0, 'cost': cost}})
        Fake.replies = [answer(0.0000063), (400, {'error': {'code': 400, 'message': 'bad'}})]
        url = self.url.replace('systemone', 'decisions')
        code, out = self.run_eval(provider='or:typesafe/jev-1.16', url=url)
        self.assertIn('refused with 400', out)
        results = [e for e in self.journal() if e['kind'] == 'result']
        self.assertEqual([r['cost'] for r in results], ['0.0000063', '0'])
        self.assertIn('bad', results[1]['error'])
        self.assertEqual(Fake.seen[0][2]['questions']['q']['type'], 'choice')
        self.run_eval(provider='or:typesafe/jev-1.16', url=url)  # resumes; the 400 row again
        self.assertEqual(len(Fake.seen), 2 + 4)
        out = io.StringIO()
        ev.summarize(self.snapshot, out)
        self.assertIn('| or:typesafe/jev-1.16 | 5 | 0 |', out.getvalue())

    def test_a_missing_key_stops_before_any_call(self):
        with unittest.mock.patch.dict('os.environ', {}, clear=True), \
                contextlib.redirect_stderr(io.StringIO()):
            code = ev.main([str(self.snapshot), '--reviewed-sha256', self.digest, '--provider',
                            'jev', '--cap', '0.01', '--max-calls', '1', '--base-url', self.url])
        self.assertEqual((code, len(Fake.seen)), (1, 0))


if __name__ == '__main__':
    unittest.main()

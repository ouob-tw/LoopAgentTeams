"""Run the board's configured command against disposable sessions and a stub HCOM."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

LAT = Path(__file__).resolve().parents[1]
OLD = LAT.parents[1] / 'local/lat'
HELPER = LAT / 'herdr-panel/lat_panel.py'


class Board(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name, XDG_CONFIG_HOME=tmp.name,
                        CODEX_THREAD_ID='sid', HCOM_INSTANCE_NAME='orch',
                        HERDR_PLUGIN_CONFIG_DIR=str(self.root / 'plugin'),
                        HERDR_PLUGIN_STATE_DIR=str(self.root / 'state'),
                        PATH=tmp.name + os.pathsep + os.defpath)
        shim = self.root / 'hcom'
        shim.write_text('#!/bin/sh\necho \'{"delivered_to":["orch"]}\'\n')
        shim.chmod(0o755)
        listing = self.root / "agents.json"
        listing.write_text('[{"name":"orch"}]')
        self.env["LAT_LEDGER_HCOM_LIST"] = str(listing)
        self.opts = [f'--workspace={self.root}', '--session-id=sid', '--seconds=7.5']
        self.cli(LAT / 'scripts/lat.py', 'session', 'activate')
        self.path = self.root / '.lat/v2/ledgers/sid-r1.json'

    def cli(self, entry, *args, data=''):
        result = subprocess.run([sys.executable, entry, *args], env=self.env, cwd=self.root,
                                input=data, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, (args, result.stderr, result.stdout))
        return result.stdout

    def board(self, *args, helper=HELPER, data=''):
        return json.loads(self.cli(helper, 'board', *args, data=data))

    def test_chain_and_embedded_card(self):
        self.cli(LAT / 'scripts/lat.py', 'ledger', 'add', '--ticket=903', '--stage=impl',
                 '--model=sample', '--live-actions=zero', '--files', 'one.py')
        self.path.write_text('{}')
        [result] = self.board('ledger', *self.opts)['ledgers']
        self.assertEqual(result['status'], 'ok', result)
        ledger = result['ledger']
        self.assertEqual(ledger['tickets'][0]['items'], [1])
        row = ledger['items'][0]
        self.assertEqual((row['settings_text'], row['live_actions']), ('sample', 'zero'))
        self.assertIn('zero', row['progress'])
        self.assertIn('one.py', row['progress'])
        log = self.path.with_suffix('.jsonl')
        log.write_text(log.read_text().replace('sample', 'forged'))
        [bad] = self.board('ledger', *self.opts)['ledgers']
        self.assertEqual(bad['status'], 'error')
        self.assertNotIn('ledger', bad)

    def test_rounds_and_reread(self):
        self.cli(LAT / 'scripts/lat.py', 'session', 'deactivate')
        self.cli(LAT / 'scripts/lat.py', 'session', 'activate')
        rounds = self.board('ledger-rounds', *self.opts)
        self.assertEqual(rounds['current']['round'], 2)
        [first] = rounds['earlier']
        self.assertEqual((first['ledger_path'], first['status']), (str(self.path), 'ok'))
        known = self.board('ledger-rounds', *self.opts, f'--known={self.path}')
        self.assertEqual(known['earlier'][0]['status'], 'known')
        self.cli(LAT / 'scripts/lat.py', 'ledger', 'add', '--ticket=903', '--stage=impl')
        self.cli(LAT / 'scripts/lat.py', 'ledger', 'start', '1', '--eta=+5m')
        [current] = self.board('ledger', *self.opts)['ledgers']
        self.assertEqual(current['ledger']['items'][0]['status'], 'in_progress')
        self.cli(LAT / 'scripts/lat.py', 'ledger', 'review-result', '--row=1',
                 '--reviewer=peer', '--finding=甲:problem')
        [updated] = self.board('ledger', *self.opts)['ledgers']
        self.assertEqual(updated['ledger']['problems'][0]['description'], 'problem')

    def test_legacy_seal_history_reread_and_rollback(self):
        # Adapted from test_lat_panel_board.LedgerTests and LedgerRoundsTests.
        folder = self.root / '.lat/sessions'
        folder.mkdir()
        first, second = [self.root / f'.lat/ledgers/old-r{n}.json' for n in (1, 2)]
        (folder / 'old.json').write_text(json.dumps(dict(
            session_id='old', status='active', workspace=str(self.root), ledger_path=str(second),
            history=[dict(ledger_path=str(first))])))
        opts = [self.opts[0], '--session-id=old', self.opts[2]]
        def legacy(path, *args):
            self.cli(OLD / 'scripts/lat-ledger.py', *args, '--ledger', path, '--by=orch')
        for path in (first, second):
            legacy(path, 'init', self.opts[0])
        [earlier] = self.board('ledger-rounds', *opts)['earlier']
        self.assertEqual((earlier['round'], earlier['status']), (1, 'ok'))
        [current] = self.board('ledger', *opts)['ledgers']
        self.assertEqual(current['ledger']['items'], [])
        legacy(second, 'add', '--ticket=#903', '--stage=impl', '--evidence=commit')
        for helper in (HELPER, OLD / 'herdr-panel/lat_panel.py'):
            [result] = self.board('ledger', *opts, helper=helper)['ledgers']
            self.assertEqual(result['ledger']['items'][0]['ticket'], '#903')
            [status] = self.board('unattended', *opts, helper=helper)['unattended']
            self.assertEqual(status['state'], 'none', status)
        second.write_text(second.read_text() + ' ')
        [bad] = self.board('ledger', *opts)['ledgers']
        self.assertIn('seal mismatch', bad['reason'])
        first.with_suffix('.json.journal.jsonl').write_text('{}\n')
        [bad] = self.board('ledger-rounds', *opts)['earlier']
        self.assertIn('journal does not end', bad['reason'])

    def test_ask_answer_and_grant(self):
        bound = self.cli(HELPER, 'bind', '--hcom-name=orch', '--client=codex', *self.opts[:2],
                         '--herdr-workspace=w', '--herdr-tab=t', '--herdr-pane=p')
        path = json.loads(bound)['binding']['questions_path']
        decisions = self.root / '.lat/decisions'
        decisions.mkdir()
        result = self.board('ask', f'--questions={path}', f'--decisions={decisions}',
                            '--advisor=exempt requirement-discussion', '--session-id=sid',
                            data='## 繼續嗎？\n\nA. 好\nB. 不要\n')
        self.assertEqual(result['status'], 'ok', result)
        def answer():
            [controller] = self.board('list')['controllers']
            question = next(q for q in controller['questions'] if q['id'] == key)
            reply = self.board('answer', f'--questions={path}', f'--id={key}', '--revision=1',
                               '--expected-section-sha256=' + question['section_sha256'], '--select=1')
            self.assertTrue(reply['notified'], reply)
            self.assertIn('- status: answered', (decisions / f'{key}.md').read_text())
        key = result['id']
        answer()
        [manual] = self.board('unattended', *self.opts)['unattended']
        self.assertEqual(manual['state'], 'none')
        entry = LAT / 'scripts/lat.py'
        self.cli(entry, 'unattended', 'request', '--goal=test', '--done=ok',
                 '--scope=sample', '--max-hours=1')
        key = 'D2'
        answer()
        self.cli(entry, 'unattended', 'create', '--evidence=D2')
        [active] = self.board('unattended', *self.opts)['unattended']
        self.assertEqual(active['version']['goal'], 'test')
        self.assertEqual(active['state'], 'active')
        self.assertEqual(active['settings']['max_hours']['value'], 1)
        self.cli(entry, 'unattended', 'close')
        self.assertEqual(self.board('unattended', *self.opts)['unattended'][0]['state'], 'none')

"""demo.py contracts: publish, overwrite, key, fragment vs full document, 14-day cleanup."""
import http.client
import contextlib
import io
import json
import importlib.util
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/demo.py'
PORT = 7161


def load():
    spec = importlib.util.spec_from_file_location('demo', SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class DemoTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        board_state = self.root / '.local/state/lat/board'
        board_state.mkdir(parents=True)
        (board_state / 'demo-share.json').write_text('{"shared": []}')
        self.env = {**os.environ, 'HOME': self.temp.name, 'DEMO_PORT': str(PORT), 'DEMO_BIND': '127.0.0.1',
                    'DEMO_HOST': '127.0.0.1', 'DEMO_DATA': str(self.root / 'data'),
                    'LAT_BOARD_STATE_DIR': str(board_state)}
        self.server = subprocess.Popen([sys.executable, str(SCRIPT), 'serve'], env=self.env)
        self.addCleanup(self.server.wait)
        self.addCleanup(self.server.terminate)
        for _ in range(50):
            try:
                http.client.HTTPConnection('127.0.0.1', PORT, timeout=1).connect()
                break
            except OSError:
                time.sleep(0.1)

    def publish(self, src, name='d1'):
        return subprocess.run([sys.executable, str(SCRIPT), 'publish', str(src), '--name', name],
                              capture_output=True, text=True, env=self.env)

    def get(self, path, headers=None):
        c = http.client.HTTPConnection('127.0.0.1', PORT, timeout=5)
        c.request('GET', path, headers=headers or {})
        r = c.getresponse()
        return r.status, r.read().decode(), r

    def make(self, text, name='src'):
        d = self.root / name
        d.mkdir(exist_ok=True)
        (d / 'index.html').write_text(text)
        return d

    def board_folder_id(self, path):
        st = path.stat()
        birth = int(subprocess.run(['stat', '-c', '%W', str(path)], capture_output=True, text=True,
                                   check=True).stdout.strip())
        # Board uses ctime when the filesystem cannot report a birth time.
        timestamp = birth * 1000 if birth > 0 else st.st_ctime_ns / 1_000_000
        return f'{st.st_dev}:{st.st_ino}:{timestamp}'

    def test_publish_prints_one_verified_url(self):
        r = self.publish(self.make('<p>hi</p>'))
        self.assertEqual(r.returncode, 0, r.stderr)
        url = r.stdout.strip()
        self.assertEqual(len(r.stdout.strip().splitlines()), 1)
        self.assertRegex(url, r'^http://127\.0\.0\.1:7161/d1/\?k=\S+$')
        status, body, _ = self.get(url.split('127.0.0.1:7161')[1])
        self.assertEqual(status, 200)
        self.assertIn('hi', body)

    def test_board_url_line_follows_when_the_board_is_set(self):
        self.env['DEMO_BOARD'] = 'https://board.example/'
        r = self.publish(self.make('<p>hi</p>'))
        self.assertEqual(r.returncode, 0, r.stderr)
        lines = r.stdout.strip().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertRegex(lines[0], r'^http://127\.0\.0\.1:7161/d1/\?k=\S+$')
        self.assertEqual(lines[1], 'https://board.example/demo/d1/')

    def test_board_url_from_the_settings_file(self):
        conf = self.root / 'demo.json'
        conf.write_text('{"board": "https://board.example"}')
        self.env['DEMO_CONFIG'] = str(conf)
        lines = self.publish(self.make('<p>hi</p>'), name='d2').stdout.strip().splitlines()
        self.assertEqual(lines[1:], ['https://board.example/demo/d2/'])

    def test_no_stash_dirs_are_served_and_key_file_is_private(self):
        self.publish(self.make('<p>a</p>'))
        self.publish(self.make('<p>b</p>'))
        data = self.root / 'data'
        self.assertEqual([p.name for p in (data / 'site').iterdir()], ['d1'])
        self.assertEqual((data / '.key').stat().st_mode & 0o777, 0o600)

    def test_publish_fails_when_server_down(self):
        self.server.terminate()
        self.server.wait()
        r = self.publish(self.make('<p>x</p>'))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('cannot be opened', r.stderr)

    def test_overwrite_shows_new_version_at_same_url(self):
        url = self.publish(self.make('<p>OLDTEXT</p>')).stdout.strip().split('127.0.0.1:7161')[1]
        self.publish(self.make('<p>NEWTEXT</p>'))
        self.assertIn('NEWTEXT', self.get(url)[1])
        self.assertNotIn('OLDTEXT', self.get(url)[1])

    def test_key_rejection_and_cookie(self):
        url = self.publish(self.make('<p>hi</p>')).stdout.strip().split('127.0.0.1:7161')[1]
        key = url.split('k=')[1]
        self.assertEqual(self.get('/d1/')[0], 403)
        self.assertEqual(self.get('/d1/?k=wrong')[0], 403)
        self.assertEqual(self.get('/d1/', {'Cookie': 'demo_key=wrong'})[0], 403)
        status, _, resp = self.get(url)
        self.assertEqual(status, 200)
        cookie = resp.getheader('Set-Cookie').split(';')[0]
        self.assertEqual(cookie, f'demo_key={key}')
        self.assertEqual(self.get('/d1/', {'Cookie': cookie})[0], 200)

    def test_cookie_covers_files_in_the_page(self):
        d = self.make('<p>hi</p>')
        (d / 'a.css').write_text('b{}')
        url = self.publish(d).stdout.strip().split('127.0.0.1:7161')[1]
        cookie = f'demo_key={url.split("k=")[1]}'
        self.assertEqual(self.get('/d1/a.css', {'Cookie': cookie})[0], 200)
        self.assertEqual(self.get('/d1/a.css')[0], 403)

    def test_no_traversal_or_listing(self):
        url = self.publish(self.make('<p>hi</p>')).stdout.strip().split('127.0.0.1:7161')[1]
        cookie = {'Cookie': f'demo_key={url.split("k=")[1]}'}
        self.assertEqual(self.get('/', cookie)[0], 404)
        self.assertNotEqual(self.get('/../../.key', cookie)[0], 200)
        self.assertNotIn('data', self.get('/.key', cookie)[1])

    def test_fragment_gets_frame_full_document_stays(self):
        u1 = self.publish(self.make('<h1>frag</h1>', 'a'), 'frag').stdout.strip().split('127.0.0.1:7161')[1]
        body = self.get(u1)[1]
        self.assertIn('<h1>frag</h1>', body)
        self.assertIn('viewport', body)
        self.assertIn('prefers-color-scheme', body)
        full = '<!doctype html><html><body>own</body></html>'
        u2 = self.publish(self.make(full, 'b'), 'full').stdout.strip().split('127.0.0.1:7161')[1]
        self.assertTrue(self.get(u2)[1].startswith('<!doctype html><html><body>own'))
        self.assertIn('demo-viewer', self.get(u2)[1])
        u3 = self.publish(self.make('  <HTML><body>own</body></HTML>', 'c'), 'full2').stdout.strip().split('127.0.0.1:7161')[1]
        self.assertNotIn('viewport', self.get(u3)[1])

    def test_frame_nav_sits_above_content_and_text_is_18px(self):
        frame = load().FRAME
        nav = re.search(r'#variants\{([^}]*)\}', frame).group(1)
        self.assertIn('position:sticky', nav)
        self.assertRegex(nav, r'z-index:\s*[1-9]\d*')  # content with opacity/transform paints above a sticky bar without it
        self.assertRegex(re.search(r'body\{([^}]*)\}', frame).group(1), r'font:\s*18px')
        button = re.search(r'#variants button\{([^}]*)\}', frame).group(1)
        self.assertIn('font:inherit', button)  # the buttons follow the 18px body

    def test_single_file_and_bad_name(self):
        f = self.root / 'one.html'
        f.write_text('<p>solo</p>')
        self.assertEqual(self.publish(f, 'solo').returncode, 0)
        self.assertNotEqual(self.publish(f, '../x').returncode, 0)
        self.assertNotEqual(self.publish(f, 'Bad Name').returncode, 0)

    def test_cleanup_removes_only_demos_older_than_14_days(self):
        demo = load()
        site = self.root / 'site'
        for n in ('old', 'fresh'):
            (site / n).mkdir(parents=True)
        now = time.time()
        os.utime(site / 'old', (now - 15 * 86400, now - 15 * 86400))
        os.utime(site / 'fresh', (now - 13 * 86400, now - 13 * 86400))
        self.assertEqual(demo.cleanup(site, now), ['old'])
        self.assertTrue((site / 'fresh').exists())
        self.assertFalse((site / 'old').exists())

    def test_shared_demo_is_kept_until_90_days_then_removed(self):
        demo = load()
        site = self.root / 'site'
        shared = site / 'shared'
        shared.mkdir(parents=True)
        state = self.root / 'board-state'
        state.mkdir()
        now = time.time()
        old = now - 15 * 86400
        os.utime(shared, (old, old))
        folder = self.board_folder_id(shared)
        (state / 'demo-share.json').write_text(json.dumps({'shared': [{'name': 'shared', 'folder': folder}]}))
        self.assertEqual(demo.cleanup(site, now, state), [])
        self.assertTrue(shared.exists())

        old = now - 90 * 86400
        os.utime(shared, (old, old))
        folder = self.board_folder_id(shared)
        (state / 'demo-share.json').write_text(json.dumps({'shared': [{'name': 'shared', 'folder': folder}]}))
        self.assertEqual(demo.cleanup(site, now, state), ['shared'])
        self.assertFalse(shared.exists())

    def test_unshared_and_replaced_shared_demo_use_14_day_cleanup(self):
        demo = load()
        site = self.root / 'site'
        for name in ('unshared', 'replaced'):
            (site / name).mkdir(parents=True)
        now = time.time()
        old = now - 15 * 86400
        for name in ('unshared', 'replaced'):
            os.utime(site / name, (old, old))
        state = self.root / 'board-state'
        state.mkdir()
        (state / 'demo-share.json').write_text(json.dumps({'shared': [{'name': 'replaced', 'folder': 'different'}]}))
        self.assertEqual(set(demo.cleanup(site, now, state)), {'unshared', 'replaced'})

    def test_unreadable_share_state_falls_back_to_14_days(self):
        demo = load()
        site = self.root / 'site'
        old = site / 'old'
        old.mkdir(parents=True)
        now = time.time()
        os.utime(old, (now - 15 * 86400, now - 15 * 86400))
        state = self.root / 'board-state'
        state.mkdir()
        (state / 'demo-share.json').write_text('{broken')
        output = io.StringIO()
        with contextlib.redirect_stderr(output):
            self.assertEqual(demo.cleanup(site, now, state), ['old'])
        self.assertIn('cannot read share state', output.getvalue())

    def test_invalid_share_state_shape_falls_back_without_stopping_cleanup(self):
        demo = load()
        site = self.root / 'site'
        old = site / 'old'
        old.mkdir(parents=True)
        now = time.time()
        os.utime(old, (now - 15 * 86400, now - 15 * 86400))
        state = self.root / 'board-state'
        state.mkdir()
        (state / 'demo-share.json').write_text('{"shared": {}}')
        self.assertEqual(demo.cleanup(site, now, state), ['old'])

    def test_kept_demo_is_never_removed_and_a_broken_keep_list_stops_cleanup(self):
        demo = load()
        site = self.root / 'site'
        now = time.time()
        old = now - 400 * 86400
        for name in ('kept', 'other'):
            (site / name).mkdir(parents=True)
            os.utime(site / name, (old, old))
        state = self.root / 'board-state'
        state.mkdir()
        (state / 'demo-share.json').write_text('{"shared": []}')
        output = io.StringIO()
        with contextlib.redirect_stderr(output):
            for broken in ('{broken', '[]', '{}', '{"kept": "kept"}'):
                (state / 'demo-keep.json').write_text(broken)
                self.assertEqual(demo.cleanup(site, now, state), [])
        self.assertIn('cannot read the keep list', output.getvalue())
        (state / 'demo-keep.json').write_text('{"kept": ["kept"]}')
        self.assertEqual(demo.cleanup(site, now, state), ['other'])
        self.assertTrue((site / 'kept').exists())

    def test_republish_refreshes_age(self):
        self.publish(self.make('<p>a</p>'))
        site = self.root / 'data/site/d1'
        old = time.time() - 20 * 86400
        os.utime(site, (old, old))
        self.publish(self.make('<p>b</p>'))
        self.assertEqual(load().cleanup(self.root / 'data/site'), [])


if __name__ == '__main__':
    unittest.main()

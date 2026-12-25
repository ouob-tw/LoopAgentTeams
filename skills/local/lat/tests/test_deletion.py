"""Deletions two advisors may approve because they can be undone (#1048). Every file is a fixture."""
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import unittest
from unittest.mock import patch

import test_ask  # also puts the skill's scripts on the path

import grants as board_grants
import lat_deletion
import questions

REAL_TRASH = [shutil.which(tool) for tool in ('trash-put', 'trash-restore')]
CARD = '## 要刪掉舊的匯出檔嗎？\n已經沒有程式在用。\n\n- A. 刪除舊匯出檔（建議）\n- B. 先不刪'
# Stand-ins that move files the way trash-cli does, for hosts without it.
PUT = '''#!/bin/sh
[ "$1" = -- ] && shift
mkdir -p "$XDG_DATA_HOME/Trash/files" "$XDG_DATA_HOME/Trash/info"
for f; do n=$(basename "$f"); mv "$f" "$XDG_DATA_HOME/Trash/files/$n"; echo "$f" > "$XDG_DATA_HOME/Trash/info/$n"; done
'''
RESTORE = '''#!/bin/sh
n=$(basename "$1"); mv "$XDG_DATA_HOME/Trash/files/$n" "$1" && rm "$XDG_DATA_HOME/Trash/info/$n"
'''


class Deletions(unittest.TestCase):
    cli, votes = test_ask.Questions.cli, test_ask.Questions.votes

    def setUp(self):
        test_ask.Questions.setUp(self)
        self.root = self.root.resolve()
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.script('trash-put', PUT)
        self.script('trash-restore', RESTORE)
        self.cron('')
        for changed in (patch.dict(os.environ, PATH=f'{self.bin}:/usr/bin:/bin'),
                        patch.object(lat_deletion, 'TEMPORARY', (str(self.root / 'scratch'),))):
            changed.start()
            self.addCleanup(changed.stop)
        self.data = self.root / 'work/exports'
        (self.data / 'sub').mkdir(parents=True)
        (self.data / 'one.csv').write_text('1,2\n')
        (self.data / 'sub/two.csv').write_text('3,4\n')
        (self.data / 'latest').symlink_to('sub/two.csv')
        self.copy = self.root / 'copies/exports'
        shutil.copytree(self.data, self.copy, symlinks=True)

    def script(self, name, text):
        (self.bin / name).write_text(text)
        (self.bin / name).chmod(0o755)

    def cron(self, line):
        self.script('crontab', f"#!/bin/sh\ncat <<'END'\n{line}\nEND\n")

    def ask(self, *paths, restore='trash', days='30', backup=(), card=CARD, extra=()):
        flags = [part for path in paths or [self.data] for part in ('--delete-path', str(path))]
        flags += [part for path in backup for part in ('--backup', str(path))]
        flags += ['--restore', restore] if restore else []
        flags += ['--keep-days', days] if days else []
        return self.cli('ask', '--subject', 'delete-user-data', '--category', 'other', '--confirm-option', 'A',
                        *flags, *extra, card=card)

    def stored(self, key):
        return (self.decisions / f'{key}.md').read_text()

    def to_user(self, reason, *args, **options):
        """The question reaches the user with this reason, and no advisor was asked."""
        calls = self.votes('A' * 3)
        out = self.ask(*args, **options)
        self.assertIn('DECIDE:', out)
        self.assertEqual(calls, [])
        key = out.split('DECIDE: ')[1].split()[0]
        text = self.stored(key)
        self.assertRegex(json.loads(text.split('\n## Card\n\n    ', 1)[1].splitlines()[0]), reason)
        self.assertNotIn('\n- restore: ', text)
        (self.decisions / f'{key}.md').unlink()  # the next case asks about the same data

    def tree(self, root):
        return lat_deletion.contents(root)

    def test_two_votes_settle_a_deletion_the_trash_gives_back(self):
        calls = self.votes(codex='A', claude='A', agy='B')
        out = self.ask()
        self.assertIn('D1 advisor-resolved A\n', out)
        self.assertIn(f'trash-put -- {self.data}\n', out)
        text = self.stored('D1')
        self.assertRegex(text, r'- restore: trash\n- keep-days: 30\n- keep-until: 20\d\d-\d\d-\d\d\n')
        self.assertIn(json.dumps(str(self.data)), text)
        self.assertIn(str(self.data), calls[0][1])
        self.assertIn('irreversible-delete', calls[0][1])
        self.assertNotIn('Use delete-user-data for', calls[0][1])
        archive = next((self.lat / 'questions').glob('*-archive.md')).read_text()
        self.assertIn('還原方法：從垃圾桶還原，至少保留 30 天', archive)
        [card] = board_grants.review(self.root, 'sid', 1, [], self.root / 'x')['view']['settlements']
        self.assertRegex(card['restore'], r'^從垃圾桶還原，至少保留 30 天（到 20\d\d-\d\d-\d\d）$')
        self.assertTrue((self.data / 'one.csv').exists())  # the tool itself deletes nothing

    @unittest.skipUnless(all(REAL_TRASH), 'trash-cli is not installed')
    def test_the_real_trash_restores_what_was_deleted(self):
        for tool in REAL_TRASH:
            (self.bin / Path(tool).name).unlink()
            (self.bin / Path(tool).name).symlink_to(tool)
        self.votes('A')
        out = self.ask()
        before = self.tree(self.data)
        command = out.split('Delete only with: ')[1].splitlines()[0]
        subprocess.run(shlex.split(command), check=True, cwd=self.root)
        self.assertFalse(self.data.exists())
        self.assertTrue((self.root / 'Trash/files/exports/one.csv').exists())
        subprocess.run(['trash-restore', str(self.data)], input='0\n', text=True, check=True, capture_output=True)
        self.assertEqual(self.tree(self.data), before)
        self.assertEqual(list((self.root / 'Trash/files').iterdir()), [])  # the check left nothing behind

    def test_a_verified_backup_restores_what_was_deleted(self):
        self.votes('A')
        self.assertIn('advisor-resolved A', self.ask(restore='backup', backup=[self.copy], days='45'))
        self.assertIn('- keep-days: 45\n', self.stored('D1'))
        before = self.tree(self.data)
        shutil.rmtree(self.data)
        shutil.copytree(self.copy, self.data, symlinks=True)
        self.assertEqual(self.tree(self.data), before)
        # The promised copy is not the advisors' to delete.
        self.to_user('D1 答應保留的備份', self.copy)

    def test_a_missing_method_or_retention_goes_to_the_user(self):
        self.to_user('還原方法', restore=None)
        self.to_user('不到 30 天', days=None)
        self.to_user('不到 30 天', days='29')
        self.to_user('對不起來', restore='backup')
        self.to_user('對不起來', backup=[self.copy])
        calls = self.votes('A')
        self.assertIn('DECIDE:', self.cli('ask', '--subject', 'delete-user-data', '--category', 'other', card=CARD))
        self.assertEqual(calls, [])
        for flags in (('--subject', 'none', '--category', 'other'),
                      ('--subject', 'delete-user-data', '--category', 'technical')):
            with self.assertRaisesRegex(ValueError, '--delete-path'):
                self.cli('ask', *flags, '--confirm-option', 'A', '--delete-path', str(self.data), card=CARD)

    def test_a_trash_that_fails_or_is_emptied_early_goes_to_the_user(self):
        for line in ('0 9 * * * trash-empty -f 29', '@daily trash-empty -f', '@daily rm -rf ~/.local/share/Trash/files',
                     '@daily trash-empty 365; trash-empty'):
            self.cron(line)
            self.to_user('定期清理')
        self.cron('0 9 * * * /usr/local/bin/trash-empty -f 365')
        self.votes('A')
        self.assertIn('advisor-resolved', self.ask())
        self.cron('')
        unit = self.root / 'systemd/user/clean.service'
        unit.parent.mkdir(parents=True)
        unit.write_text('[Service]\nExecStart=trash-empty 7\n')
        self.to_user('定期清理')
        unit.unlink()
        self.script('trash-restore', '#!/bin/sh\nexit 0\n')
        self.to_user('還原試做失敗')
        self.script('trash-put', '#!/bin/sh\nexit 1\n')
        self.to_user('無法核對')
        with patch('shutil.which', return_value=None):
            self.to_user('垃圾桶工具')

    def test_a_backup_that_differs_or_does_not_last_goes_to_the_user(self):
        def case(reason, backup):
            self.to_user(reason, restore='backup', backup=[backup])

        (self.copy / 'one.csv').write_text('1,9\n')
        case('和原檔不同', self.copy)
        (self.copy / 'one.csv').unlink()
        case('和原檔不同', self.copy)
        case('不存在', self.root / 'nowhere')
        (self.copy / 'one.csv').hardlink_to(self.data / 'one.csv')
        case('同一個檔案', self.copy)
        case('放在一起', self.data / 'sub')
        shutil.copytree(self.data, self.root / 'scratch/exports', symlinks=True)
        case('會被清掉', self.root / 'scratch/exports')
        shutil.copytree(self.data, self.root / 'Trash/files/exports', symlinks=True)
        case('會被清掉', self.root / 'Trash/files/exports')
        link = self.root / 'link'
        link.symlink_to(self.data)
        case('捷徑', link)
        self.to_user('對應的備份', self.data / 'one.csv', self.data / 'sub', restore='backup', backup=[self.copy])

    def test_secret_files_always_go_to_the_user(self):
        for name in ('.env', 'prod.env', '.keys/a', 'id_ed25519', 'server.PEM', 'api_key.txt', 'secrets.yaml',
                     '.ssh/config', 'client.key.bak', '密碼.txt'):
            path = self.data / 'deep' / name
            path.parent.mkdir(parents=True)
            path.write_text('x')
            self.to_user('機密', self.data)
            self.to_user('機密', path)
            shutil.rmtree(self.data / 'deep')
        (self.data / 'notes.txt').write_text('-----BEGIN OPENSSH ' + 'PRIVATE KEY-----\n')
        self.to_user('機密檔')
        self.to_user('機密檔', restore='backup', backup=[self.copy])
        (self.data / 'notes.txt').unlink()
        with patch.object(lat_deletion, '__file__', str(self.root / 'a/b/c.py')):
            self.to_user('機密檔名單')

    def test_paths_that_are_not_what_was_declared_go_to_the_user(self):
        link = self.root / 'work/link'
        link.symlink_to(self.data)
        for path, reason in ((self.root / 'work/gone', '不存在'), (link, '捷徑'), (link / 'sub', '捷徑'),
                             ('work/exports', '完整路徑'), (f'{self.data}/../exports', '完整路徑'),
                             (f'{self.data}/*', '不存在'), (self.root, '這個位置'), (self.root.parent, '這個位置'),
                             ('/', '完整路徑'), (self.lat, '這個位置')):
            with self.subTest(path=path):
                self.to_user(reason, path)
        self.to_user('重疊', self.data, self.data / 'sub')
        os.mkfifo(self.data / 'pipe')
        self.to_user('不是一般檔案')

    def test_a_card_that_says_more_than_was_declared_goes_to_the_user(self):
        for text in ('用 shred 處理。', '之後無法還原。', '刪完清空垃圾桶。', '也 DROP TABLE orders。', '資料會永久消失。',
                     '一起刪 /srv/other/data。', '一起刪 ~/photos。', f'也刪 {self.data}-old。', f'也刪 {self.data}/../x。'):
            with self.subTest(text=text):
                self.to_user('卡片寫到', card=CARD.replace('已經沒有程式在用。', text))
        self.to_user('選項 B 也提到刪除', card=CARD.replace('先不刪', '連原始檔一起刪'))
        self.to_user('選項 B 也提到刪除', card=CARD + '\n  原始檔直接清掉。')
        self.votes('A')
        named = CARD.replace('已經沒有程式在用。', f'位置：{self.data}/sub 和 ~/work/exports。')
        self.assertIn('advisor-resolved', self.ask(card=named))

    def test_spending_on_the_card_still_goes_to_the_user(self):
        calls = self.votes('A')
        self.assertIn('DECIDE:', self.ask(card=CARD.replace('已經沒有程式在用。', '需要加購空間。')))
        self.assertEqual(calls, [])

    def test_the_users_own_rule_about_deletion_keeps_every_deletion(self):
        config = self.root / 'lat/preauth.toml'
        config.parent.mkdir(exist_ok=True)
        config.write_text('[advisor]\nmust_ask = ["刪除使用者資料"]\n')
        self.to_user('must_ask 仍寫著')
        config.write_text(f'[advisor]\nmust_ask = ["{lat_deletion.DELETE_RULE}"]\n')
        self.votes('A', agy=[dict(vote='A', reason='x', must_ask=lat_deletion.DELETE_RULE)])
        self.assertIn('DECIDE:', self.ask())
        (self.decisions / 'D1.md').unlink()
        self.votes('A')
        self.assertIn('advisor-resolved', self.ask())

    def test_one_advisors_mark_or_two_votes_to_ask_send_it_to_the_user(self):
        for mark in ('irreversible-delete', 'undeclared-delete', 'secret-file', 'spend', 'user-refused'):
            with self.subTest(mark=mark):
                self.votes('AA', agy=[dict(vote='A', reason='x', must_ask=mark)] * 2)
                self.assertIn('DECIDE:', self.ask())
                self.assertNotIn('\n- restore: ', self.stored('D1'))
                (self.decisions / 'D1.md').unlink()

    def test_choosing_to_keep_the_data_records_no_restore(self):
        self.votes('B')
        out = self.ask()
        self.assertIn('advisor-resolved B', out)
        self.assertNotIn('trash-put', out)
        self.assertNotIn('\n- restore: ', self.stored('D1'))

    def test_data_that_changes_during_the_vote_goes_to_the_user(self):
        self.votes('AA')
        real = test_ask.ask_votes.consult

        def slow(change):
            def consult(*args, **options):
                change()
                return real(*args, **options)
            return patch('lat_ask_votes.consult', side_effect=consult)

        with slow(lambda: (self.data / 'new.csv').write_text('x')):
            self.assertIn('DECIDE:', self.ask())
        self.assertIn('投票期間', self.stored('D1'))
        (self.decisions / 'D1.md').unlink()
        (self.data / 'new.csv').unlink()
        with slow(lambda: (self.copy / 'one.csv').unlink()):
            self.assertIn('DECIDE:', self.ask(restore='backup', backup=[self.copy]))

    def test_a_rule_the_user_adds_during_the_vote_leaves_no_restore_on_record(self):
        self.votes('A')
        listed = test_ask.ask.subjects()
        with patch.object(test_ask.ask, 'subjects', side_effect=[listed, [*listed, 'new rule']]):
            self.assertIn('DECIDE:', self.ask())
        self.assertNotIn('\n- restore: ', self.stored('D1'))

    def test_what_already_reached_the_user_stays_with_the_user(self):
        def again(path=self.data):
            calls = self.votes('A')
            out = self.ask(path)
            self.assertEqual(calls, [])
            self.assertIn('DECIDE:', out)

        self.votes('A')
        self.assertIn('DECIDE: D1', self.ask(days='5'))  # pending
        again(self.data / 'sub')
        questions.record_chat_answer(self.panel, self.decisions, 'D1', 'B. 先不刪', 'chat')
        questions.record_chat_answer(self.panel, self.decisions, 'D2', 'B. 先不刪', 'chat')
        again()
        # An open question that named no path may be about the same data.
        other = self.root / 'work/other'
        other.mkdir()
        self.cli('ask', '--subject', 'delete-user-data', '--category', 'other', card=CARD)
        again(other)

    def test_an_overruled_deletion_stays_with_the_user(self):
        self.votes('A')
        self.assertIn('advisor-resolved', self.ask())
        self.cli('ask', '--reopen', 'D1')
        calls = self.votes('A')
        self.assertIn('DECIDE:', self.ask())
        self.assertEqual(calls, [])


if __name__ == '__main__':
    unittest.main()

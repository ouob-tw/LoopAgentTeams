"""Deletions two advisors may approve because they can be undone (#1048). Every file is a fixture."""
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import tarfile
import time
import unittest
import zipfile
from unittest.mock import patch

import test_ask  # also puts the skill's scripts on the path

import grants as board_grants
import lat_deletion
import questions

REAL_TRASH = [shutil.which(tool) for tool in ('trash-put', 'trash-restore')]
CARD = '## 要刪掉舊的匯出檔嗎？\n已經沒有程式在用。\n\n- A. 刪除舊匯出檔（建議）\n- B. 先不刪'
# Stand-ins that move files the way trash-cli does, for hosts without it. Like it, they percent-encode the path.
PUT = '''#!/bin/sh
[ "$1" = -- ] && shift
T="$XDG_DATA_HOME/Trash"; mkdir -p "$T/files" "$T/info"
for f; do
  n=$(basename "$f"); while [ -e "$T/info/$n.trashinfo" ]; do n="${n}_1"; done
  printf '[Trash Info]\\nPath=%s\\n' "$(printf %s "$f" | sed 's/%/%25/g')" > "$T/info/$n.trashinfo"; mv "$f" "$T/files/$n"
done
'''
RESTORE = '''#!/bin/sh
n=$(basename "$1"); mv "$XDG_DATA_HOME/Trash/files/$n" "$1" && rm "$XDG_DATA_HOME/Trash/info/$n.trashinfo"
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
        self.settings([lat_deletion.DELETE_RULE])
        lat_deletion.register(self.parser._subparsers._group_actions[0])
        self.data = self.root / 'work/exports'
        (self.data / 'sub').mkdir(parents=True)
        (self.data / 'one.csv').write_text('1,2\n')
        (self.data / 'sub/two.csv').write_text('3,4\n')
        (self.data / 'latest').symlink_to('sub/two.csv')
        self.copy = self.root / 'copies/exports'
        shutil.copytree(self.data, self.copy, symlinks=True)

    def settings(self, rules):
        config = self.root / 'lat/preauth.toml'
        config.parent.mkdir(exist_ok=True)
        config.write_text(f'[advisor]\nmust_ask = {json.dumps(rules, ensure_ascii=False)}\n')

    def script(self, name, text):
        (self.bin / name).write_text(text)
        (self.bin / name).chmod(0o755)

    def cron(self, line):
        self.script('crontab', f"#!/bin/sh\ncat <<'END'\n{line}\nEND\n")

    def ask(self, *paths, restore='trash', days='30', backup=(), card=CARD, extra=('--keep-option', 'B')):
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
        card = json.loads(text.split('\n## Card\n\n    ', 1)[1].splitlines()[0])
        self.assertRegex(re.sub(r'\\(.)', r'\1', card), reason)  # as Markdown shows it
        self.assertNotIn('\n- restore: ', text)
        (self.decisions / f'{key}.md').unlink()  # the next case asks about the same data
        return card

    def tree(self, root):
        return lat_deletion.contents(root)

    def test_two_votes_settle_a_deletion_the_trash_gives_back(self):
        calls = self.votes(codex='A', claude='A', agy='B')
        out = self.ask()
        self.assertIn('D1 advisor-resolved A\n', out)
        self.assertRegex(out, r'lat\.py delete D1 --client codex\n')
        text = self.stored('D1')
        self.assertIn(f'- approves: 只刪除 {self.data}；從垃圾桶還原；刪除後至少保留 30 天', text)
        self.assertRegex(text, r'- restore: trash\n- keep-days: 30\n- keep-until: 20\d\d-\d\d-\d\d\n')
        self.assertIn(json.dumps(str(self.data)), text)
        for told in (f'只刪除 `{self.data}`；', 'sub/two.csv', '其他文字提到的動作都不算核准', '- B. 不刪除，資料全部保留'):
            self.assertIn(told, calls[0][1])
        self.assertIn('irreversible-delete', calls[0][1])
        self.assertNotIn('Use delete-user-data for', calls[0][1])
        archive = next((self.lat / 'questions').glob('*-archive.md')).read_text()
        self.assertIn('還原方法：從垃圾桶還原，至少保留 30 天', archive)
        [card] = board_grants.review(self.root, 'sid', 1, [], self.root / 'x')['view']['settlements']
        self.assertRegex(card['restore'], r'^從垃圾桶還原，至少保留 30 天（到 20\d\d-\d\d-\d\d）$')
        self.assertEqual(card['deletes'], str(self.data))
        self.assertEqual(lat_deletion.deleted({'restore': 'trash', 'delete-paths': '["/a", "/b", "/c", "/d"]'}), '/a、/b、/c 等 4 個')
        self.assertTrue((self.data / 'one.csv').exists())  # the tool itself deletes nothing

    @unittest.skipUnless(all(REAL_TRASH), 'trash-cli is not installed')
    def test_the_real_trash_restores_what_was_deleted(self):
        for tool in REAL_TRASH:
            (self.bin / Path(tool).name).unlink()
            (self.bin / Path(tool).name).symlink_to(tool)
        self.votes('A')
        self.ask()
        before = self.tree(self.data)
        self.cli('delete', 'D1')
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
        self.cli('delete', 'D1')
        self.assertEqual(list(self.data.parent.iterdir()), [])
        shutil.copytree(self.copy, self.data, symlinks=True)
        self.assertEqual(self.tree(self.data), before)
        # The promised copy is not the advisors' to delete.
        self.to_user('D1 答應保留的備份', self.copy)

    def test_a_missing_method_or_retention_goes_to_the_user(self):
        self.to_user('還原方法', restore=None)
        self.to_user('別的選項', extra=())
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
        with patch.object(lat_deletion, 'TEMPORARY', (str(self.root / 'Trash'),)):
            self.to_user('垃圾桶放在會被清掉')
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
        with zipfile.ZipFile(self.data / 'a.bin', 'w') as archive:
            archive.writestr('one.csv', 'x')
        self.to_user('壓縮檔')
        with tarfile.open(self.data / 'a.bin', 'w') as archive:
            archive.add(self.data / 'one.csv')
        self.to_user('壓縮檔')
        (self.data / 'a.bin').unlink()
        (self.data / 'notes.txt').write_text('x' * (2 << 20) + '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----\n')
        self.to_user('機密檔')
        self.to_user('機密檔', restore='backup', backup=[self.copy])
        (self.data / 'notes.txt').unlink()
        with patch.object(lat_deletion, 'MAX_BYTES', 3):
            self.to_user('檔案太大')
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

    def test_a_card_that_names_more_than_was_declared_goes_to_the_user(self):
        d = self.data
        for text in ('用 shred 處理。', '之後無法還原。', '也 DROP TABLE orders。', '資料會永久消失。',
                     '執行 docker compose down -v', '也刪資料庫 orders 資料表的舊資料', '也移除 Docker 的 pgdata volume',
                     '也刪掉雲端硬碟上的同一批', 'lab:/srv/data', 'lab:data', '也刪:/srv/other', '也刪：/srv/other', 's3://bucket/old',
                     'file:///srv/x', '../other', 'work/other', f'{d}*', f'{d}{{,-old}}', f'{d}/sub與/srv/other/data',
                     f'{d}-old', f'{d}的備份', f'{d}/../x', f'{d}/sub/none', f'lab:{d}', '~/photos', '$DATA', 'old?.csv',
                     'three.csv 也刪', '一起刪 orders.db'):
            with self.subTest(text=text):
                self.to_user('卡片寫到', card=CARD.replace('已經沒有程式在用。', text))
        self.votes('A')
        named = CARD.replace('已經沒有程式在用。', f'位置：{d}/sub，和 ~/work/exports。連 one.csv 也不用了。')
        self.assertIn('advisor-resolved', self.ask(card=named))

    def test_only_the_declared_deletion_or_keeping_the_data_can_be_settled(self):
        """Prose the tool cannot judge: only its own two options are on the card, and one mark sends it to the user."""
        for text in ('砍掉整個資料夾，不留備份', '直接砍掉', '覆蓋掉', '重置資料庫', '格式化磁碟', '把原始檔殺掉',
                     '不進垃圾桶直接處理掉', '先不刪備份，資料庫重置', 'drop orders', 'overwrite the originals',
                     'reset the database', 'prune everything', '覆寫成空白檔', '格式化那顆磁碟', 'git clean -xfd'):
            with self.subTest(option=text):
                self.to_user('別的選項', card=CARD.replace('先不刪', text), extra=())
                self.to_user('別的選項', card=f'{CARD}\n- C. {text}')
                calls = self.votes('B')
                out = self.ask(card=CARD.replace('先不刪', text))
                self.assertFalse(any(f'- B. {text}' in json.loads(prompt[prompt.index('{"card"'):])['card'] for _, prompt in calls))
                if calls:
                    self.assertIn('advisor-resolved B', out)
                    self.assertIn('- approves: 不刪除任何資料\n', self.stored('D1'))
                    with self.assertRaisesRegex(ValueError, 'Nothing was deleted'):
                        self.cli('delete', 'D1')
                (self.decisions / 'D1.md').unlink()
        for text in ('不留備份，刪完拿不回來', '刪了就沒了', '不進垃圾桶，直接刪', '清空回收桶'):
            with self.subTest(text=text):
                card = CARD.replace('已經沒有程式在用。', text)
                calls = self.votes('A', agy=[dict(vote='A', reason='x', must_ask='irreversible-delete')])
                self.assertIn('DECIDE:', self.ask(card=card))
                self.assertIn('card is ambiguous on any of these, set the mark', calls[0][1])
                (self.decisions / 'D1.md').unlink()
                self.votes('A')
                self.ask(card=card)
                approves = next(x for x in self.stored('D1').splitlines() if x.startswith('- approves: '))
                self.assertNotIn(text, approves)
                (self.decisions / 'D1.md').unlink()

    def test_spending_on_the_card_still_goes_to_the_user(self):
        calls = self.votes('A')
        self.assertIn('DECIDE:', self.ask(card=CARD.replace('已經沒有程式在用。', '需要加購空間。')))
        self.assertEqual(calls, [])

    def test_only_the_exact_rule_opens_the_vote(self):
        opened = lat_deletion.DELETE_RULE
        for rules in ([], ['刪除使用者資料'], [opened + '。'], *([opened, other] for other in (
                '刪除使用者資料', '移除使用者資料', '清除資料', '抹除使用者資料', 'remove user data', 'Wipe anything'))):
            with self.subTest(rules=rules):
                self.settings(rules)
                self.to_user('must_ask')
        (self.root / 'lat/preauth.toml').unlink()
        self.to_user('must_ask')
        self.settings([opened, '新訂閱、升級方案、綁定付款方式'])
        self.votes('A', agy=[dict(vote='A', reason='x', must_ask=opened)])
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
        self.assertNotIn('lat.py delete', out)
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
        self.assertIn('有變動', self.stored('D1'))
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

    def settle(self, method='trash'):
        self.votes('A')
        self.assertIn('advisor-resolved A', self.ask(restore=method, backup=[self.copy] if method == 'backup' else []))

    def refused(self, reason):
        """The command deletes nothing: the work folder, the backup and the record are as before."""
        def state():
            return [lat_deletion.signature(self.root / part) for part in ('work', 'copies')], self.stored('D1')

        before = state()
        with self.assertRaisesRegex(ValueError, reason):
            self.cli('delete', 'D1')
        self.assertEqual(state(), before)

    def test_the_command_refuses_whatever_changed_after_the_settlement(self):
        def swapped_for(make):
            def change():
                self.data.rename(self.root / 'work/moved')
                make()
            return change

        def linked_parent():
            (self.root / 'work').rename(self.root / 'real')
            (self.root / 'work').symlink_to(self.root / 'real')

        cases = dict(
            changed=lambda: (self.data / 'one.csv').write_text('9,9\n'),
            added=lambda: (self.data / 'new.csv').write_text('x'),
            gone=lambda: self.data.rename(self.root / 'work/moved'),
            link=swapped_for(lambda: self.data.symlink_to(self.root / 'work/moved')),
            copy=swapped_for(lambda: shutil.copytree(self.root / 'work/moved', self.data, symlinks=True)),
            parent=linked_parent,
            inner=lambda: ((self.data / 'sub/two.csv').unlink(), (self.data / 'sub/two.csv').symlink_to('/etc/hostname')),
            backup=lambda: (self.copy / 'one.csv').write_text('9,9\n'),
            settings=lambda: self.settings(['刪除使用者資料']))
        for method in ('trash', 'backup'):
            for name, change in cases.items():
                if (method, name) == ('trash', 'backup'):
                    continue
                with self.subTest(method=method, name=name):
                    self.settle(method)
                    change()
                    self.refused('Nothing was deleted')
                (self.decisions / 'D1.md').unlink()
                self.settings([lat_deletion.DELETE_RULE])
                if (self.root / 'work').is_symlink():
                    (self.root / 'work').unlink()
                for part in ('work', 'copies', 'real'):
                    shutil.rmtree(self.root / part, ignore_errors=True)
                (self.data / 'sub').mkdir(parents=True)
                (self.data / 'one.csv').write_text('1,2\n')
                (self.data / 'sub/two.csv').write_text('3,4\n')
                shutil.copytree(self.data, self.copy)

    def test_a_deletion_runs_once_and_only_while_it_is_settled(self):
        self.settle()
        self.cli('delete', 'D1')
        self.assertFalse(self.data.exists())
        self.assertRegex(self.stored('D1'), r'- deleted-at: 20')
        self.data.mkdir()  # new data at the same place
        self.refused('was carried out')
        (self.decisions / 'D1.md').unlink()
        self.settle()
        self.cli('ask', '--reopen', 'D1')
        self.refused('no settled deletion')

    def test_a_file_a_program_holds_open_is_not_deleted_from_a_backup(self):
        self.settle('backup')
        with (self.data / 'one.csv').open():
            self.refused('還有程式開著')
        self.cli('delete', 'D1')

    def test_a_swap_during_the_run_puts_everything_back(self):
        self.settle('backup')
        rename = os.rename

        def swap(source, target):
            if Path(source) == self.data:
                rename(self.data, self.root / 'work/moved')
                self.data.symlink_to(self.root / 'copies')
            rename(source, target)

        with patch('os.rename', side_effect=swap), self.assertRaisesRegex(ValueError, 'did not finish'):
            self.cli('delete', 'D1')
        self.assertTrue(self.data.is_symlink())
        self.assertEqual(sorted(p.name for p in self.data.parent.iterdir()), ['exports', 'moved'])
        self.assertTrue((self.root / 'work/moved/one.csv').exists() and (self.copy / 'one.csv').exists())
        self.assertIn('沒有完成', self.stored('D1'))
        self.refused('did not finish')

    def test_an_interrupted_run_deletes_nothing_more(self):
        class Killed(BaseException):
            pass

        self.settle('backup')
        with patch('shutil.rmtree', side_effect=Killed), self.assertRaises(Killed):
            self.cli('delete', 'D1')
        aside = self.root / 'work/.lat-delete-D1'
        self.assertTrue((aside / 'exports/one.csv').exists())
        self.refused(f'moved aside, maybe partly deleted: {aside}/exports')
        (self.decisions / 'D1.md').unlink()
        (aside / 'exports').rename(self.data)
        aside.rmdir()
        self.settle()
        with patch('lat_deletion.trash', side_effect=Killed), self.assertRaises(Killed):
            self.cli('delete', 'D1')
        self.refused('something is at the path')

    def real_trash(self):
        if all(REAL_TRASH):
            for tool in REAL_TRASH:
                (self.bin / Path(tool).name).unlink()
                (self.bin / Path(tool).name).symlink_to(tool)

    def undo_lines(self, *paths, **options):
        self.votes('A')
        self.ask(*paths, **options)
        try:
            lines = self.cli('delete', 'D1').split('Undo, one line per path:\n')[1].splitlines()
            self.assertEqual(len(lines), len(paths))
            self.assertFalse(any(os.path.lexists(path) for path in paths))
            for line in lines:
                self.assertIn(f'    {line}\n', self.stored('D1'))
        finally:
            (self.decisions / 'D1.md').unlink()
        return lines

    def undo_brings_every_path_back(self, method, *, backwards=False):
        work, copies = self.root / 'work', self.root / 'copies'
        for name, text in (("it's old", '5,6'), ('a', 'linked'), ('c', 'third'), ('x/same', 'x'), ('y/same', 'y'), ('é %41', 'odd')):
            (work / name).parent.mkdir(exist_ok=True)
            (work / name).write_text(text)
        (work / 'b').hardlink_to(work / 'a')
        names = ['exports/one.csv', 'exports/sub', "it's old", 'a', 'b', 'c', 'x/same', 'y/same', 'é %41']
        names = names[::-1] if backwards else names
        # An older entry of the same path is in the trash already.
        old = (self.data / 'one.csv').read_text()
        (self.data / 'one.csv').write_text('older')
        subprocess.check_call(['trash-put', '--', str(self.data / 'one.csv')])
        (self.data / 'one.csv').write_text(old)
        shutil.rmtree(copies)
        shutil.copytree(work, copies, symlinks=True)
        before = self.tree(work)
        lines = self.undo_lines(*(work / name for name in names), restore=method,
                                backup=[copies / name for name in names] if method == 'backup' else [])
        self.assertEqual([line for line in lines if line.startswith('#')], [])
        for line in lines:
            subprocess.check_call(line, shell=True)
        after = self.tree(work)
        self.assertEqual({name: (before.get(name), after.get(name)) for name in {*before, *after}
                          if before.get(name) != after.get(name)}, {})
        # Only the older entry is left in the trash.
        self.assertEqual([len(list((self.root / 'Trash' / part).iterdir())) for part in ('files', 'info')], [1, 1])

    def test_the_printed_undo_brings_every_path_back_from_the_trash(self):
        self.undo_brings_every_path_back('trash')

    def test_the_printed_undo_brings_every_path_back_from_the_trash_in_reverse(self):
        self.undo_brings_every_path_back('trash', backwards=True)

    @unittest.skipUnless(all(REAL_TRASH), 'trash-cli is not installed')
    def test_the_printed_undo_brings_every_path_back_from_the_real_trash(self):
        self.real_trash()
        self.undo_brings_every_path_back('trash')

    @unittest.skipUnless(all(REAL_TRASH), 'trash-cli is not installed')
    def test_the_printed_undo_brings_every_path_back_from_the_real_trash_in_reverse(self):
        self.real_trash()
        self.undo_brings_every_path_back('trash', backwards=True)

    def undo_from_a_backup(self, **options):
        # Moving one hard link changes the other's ctime. The pause makes the clock tick between them every time.
        rename = os.rename

        def later(*args):
            time.sleep(0.02)
            rename(*args)

        with patch('os.rename', side_effect=later):
            self.undo_brings_every_path_back('backup', **options)

    def test_the_printed_undo_brings_every_path_back_from_a_backup(self):
        self.undo_from_a_backup()

    def test_the_printed_undo_brings_every_path_back_from_a_backup_in_reverse(self):
        self.undo_from_a_backup(backwards=True)

    def test_an_undo_leaves_what_is_there_and_restores_the_rest(self):
        self.real_trash()
        work = self.root / 'work'
        for method in ('trash', 'backup'):
            with self.subTest(method=method):
                paths = [work / f'{method}-{name}' for name in ('back', 'link', 'free')]
                for path in paths:
                    path.write_text(path.name)
                    shutil.copy2(path, self.root / 'copies' / path.name)
                lines = self.undo_lines(*paths, restore=method, backup=[self.root / 'copies' / p.name for p in paths]
                                        if method == 'backup' else [])
                paths[0].write_text('new')
                paths[1].symlink_to('nowhere')
                self.assertNotEqual(subprocess.call('\n'.join(lines[:2]), shell=True, stderr=subprocess.DEVNULL), 0)
                subprocess.check_call('\n'.join(lines), shell=True, stderr=subprocess.DEVNULL)
                self.assertEqual((paths[0].read_text(), os.readlink(paths[1]), paths[2].read_text()),
                                 ('new', 'nowhere', paths[2].name))

    def test_a_path_without_a_single_trash_entry_gets_no_undo_line(self):
        self.script('trash-put', PUT.replace('Path=%s', 'Path=%s.other'))
        other = self.root / 'work/other'
        other.write_text('x')
        for line in self.undo_lines(self.data, other):
            self.assertRegex(line, '^# No single trash entry for ')

    def test_a_write_while_the_moved_data_is_compared_puts_it_back(self):
        self.settle('backup')
        real, aside = lat_deletion.contents, self.root / 'work/.lat-delete-D1/exports'

        def late(root, *args):
            found = real(root, *args)
            if root == aside:
                (aside / 'one.csv').write_text('late row\n')
                self.data.mkdir()  # and the program makes its folder again
            return found

        with patch('lat_deletion.contents', side_effect=late), self.assertRaisesRegex(
                ValueError, f'moved aside, maybe partly deleted: {aside}; what is at the path now is something else'):
            self.cli('delete', 'D1')
        self.assertEqual((aside / 'one.csv').read_text(), 'late row\n')

    def test_a_deletion_that_was_put_back_says_the_data_is_still_there(self):
        self.settle('backup')
        real, moved = lat_deletion.contents, self.root / 'work/.lat-delete-D1/exports'

        def late(root, *args):
            found = real(root, *args)
            if root == moved:
                (moved / 'late.csv').write_text('late row')
            return found

        with patch('lat_deletion.contents', side_effect=late), self.assertRaisesRegex(
                ValueError, f'{self.data}: still there, not deleted'):
            self.cli('delete', 'D1')
        self.assertTrue((self.data / 'late.csv').exists())

    def test_a_program_working_in_the_folder_stops_a_backup_deletion(self):
        self.settle('backup')
        with subprocess.Popen(['sleep', '60'], cwd=self.data) as program:
            try:
                self.refused('還有程式開著')
            finally:
                program.kill()

    def test_the_advisors_read_the_reasons_beside_the_options(self):
        calls = self.votes('B')
        self.ask(card=CARD + '，會計下月還要用')
        self.assertIn('會計下月還要用', calls[0][1])
        self.assertIn('not part of the approval', calls[0][1])
        self.assertNotIn('會計下月還要用', self.stored('D1').split('## Card')[0])

    def test_a_path_on_the_card_keeps_its_characters(self):
        odd = self.root / 'work/my__init__ *old* `x`'
        odd.write_text('x')
        self.votes('A')
        self.ask(odd)
        self.assertIn(f'只刪除 `` {odd} ``；', json.loads(self.stored('D1').split('\n## Card\n\n    ', 1)[1].splitlines()[0]))
        (self.decisions / 'D1.md').unlink()
        card = self.to_user('不存在', self.root / 'work/my__init__ *old*')
        self.assertIn(r'my\_\_init\_\_ \*old\*', card)

    def test_a_trash_that_took_something_else_is_reported(self):
        self.settle()
        self.script('trash-put', PUT.replace('mv "$f"', 'case $f in */exports) mv "$f" "$f.x"; mkdir "$f";; esac; mv "$f"'))
        with self.assertRaisesRegex(ValueError, '不是核對過的檔案'):
            self.cli('delete', 'D1')
        self.assertNotIn('- deleted-at: ', self.stored('D1'))


if __name__ == '__main__':
    unittest.main()

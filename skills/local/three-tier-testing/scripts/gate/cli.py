"""The command line: arguments in, one command module loaded and called."""
import argparse
import sys

from .common import SCRIPT, warn
from .storage import state_elsewhere


def run_or_affected(args, command, parser, argv):
    warning = None
    # A registered run reports its location once, regardless of how many suites it launches.
    if not getattr(args, 'new_tests_checked', False):
        moved = state_elsewhere(evidence=args.purpose is not None)
        if moved:
            here, usual, temporary_home = moved
            if temporary_home:
                import shlex
                warn(f'the records of this run go to {here}, but merge, install and deploy checks read '
                     f'{usual}: HOME or XDG_STATE_HOME points at a temporary folder. Run the gate in the '
                     'normal environment and set the temporary home inside the test command, or keep the '
                     f'records in the usual place:\n  SUITE_GATE_STATE_DIR={shlex.quote(str(usual))} '
                     + shlex.join(['uv', 'run', '--no-project', 'python', str(SCRIPT), *argv]))
                if args.purpose:
                    warn(f'not started: a --purpose {args.purpose} run is evidence, and nothing would find it there')
                    return 2
            else:
                warning = (f'合併與推送檢查讀不到這份紀錄（寫入 {here}）。'
                           '請還原 HOME 並取消設定 XDG_STATE_HOME 與 SUITE_GATE_STATE_DIR，'
                           f'使用預設狀態資料夾 {usual} 重跑。')
                warn(warning)
    try:
        if args.action == 'affected':
            if command:
                parser.error('affected takes no command')
            from .affected import cmd_affected
            return cmd_affected(args.base, args.purpose)
        if args.registered is not None:
            if command:
                parser.error('run --registered takes no command after --')
            from .full_run import cmd_run_registered
            return cmd_run_registered(args.registered, args.rerun, args.purpose, args.reason)
        if not command:
            parser.error('run needs the suite command after --')
        from .full_run import cmd_run
        return cmd_run(args.rerun, args.purpose, args.reason, command, args.new_tests_checked)
    finally:
        if warning:
            warn(f'總結：{warning}')


def status_options(parser):
    parser.add_argument('--json', action='store_true')
    parser.add_argument('--fingerprint', metavar='PREFIX', help='only records for this fingerprint')
    parser.add_argument('--limit', type=int, default=10)


def estimate_options(parser):
    parser.add_argument('--commit', help='default HEAD')


def run_status(args):
    from .status import cmd_status
    return cmd_status(args.json, args.fingerprint, args.limit)


def run_estimate(args):
    from .estimate import cmd_estimate
    return cmd_estimate(args.commit)


# Asked often and expected at once: only their own options are built, not those of every command.
QUICK = {'status': (status_options, run_status), 'estimate': (estimate_options, run_estimate)}


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    original_argv = argv
    # A hook that exits 2 would block every command, so the hook does not check this.
    if not sys.platform.startswith('linux') and argv[:1] in (
            ['run'], ['status'], ['affected'], ['cleanup-done'],
            ['background'], ['clean-remote'], ['install-background']):
        warn('only Linux is supported')
        return 2
    if argv and argv[0] in QUICK and '--' not in argv:
        options, run_quick = QUICK[argv[0]]
        # A width of its own: argparse loads shutil on every start to ask the terminal for one.
        parser = argparse.ArgumentParser(prog=f'suite-gate.py {argv[0]}', formatter_class=(
            lambda prog: argparse.HelpFormatter(prog, width=100)))
        options(parser)
        return run_quick(parser.parse_args(argv[1:]))
    command = []
    if '--' in argv:
        cut = argv.index('--')
        argv, command = argv[:cut], argv[cut + 1:]
    parser = argparse.ArgumentParser(prog='suite-gate.py', description='Host-wide full-suite gate.',
        epilog='The light command was removed. Run individual test files and builds directly '
               'with your usual resource limits. Use affected for merge evidence.')
    sub = parser.add_subparsers(dest='action', required=True)
    run = sub.add_parser('run', help='run [--rerun REASON] -- COMMAND or run --registered --purpose release')
    run.add_argument('--rerun', metavar='REASON', help='ignore an existing pass')
    run.add_argument('--purpose', choices=('post-merge', 'release'))
    run.add_argument('--reason', metavar='TEXT', help='custom purpose')
    # For the suites `run --registered` starts: it checked the commit, and what a suite writes
    # into the checkout they share is not a new test of the change.
    run.add_argument('--new-tests-checked', action='store_true', help=argparse.SUPPRESS)
    run.add_argument('--registered', nargs='*', metavar='SUITE', help='all or named suites in a clean HEAD checkout')
    affected = sub.add_parser('affected', help='select tests for this change')
    affected.add_argument('--base', metavar='REV', help='override the integration merge base')
    affected.add_argument('--purpose', choices=('pre-merge', 'post-merge'), help='record a summary (post-merge requires --base)')
    status_options(sub.add_parser('status', help='show running and queued suites and recent records'))
    done = sub.add_parser('cleanup-done', help='reset cleanup windows')
    done.add_argument('--command', help='one suite in this directory')
    done.add_argument('--baseline', type=float, metavar='SECONDS', help='requires --command')
    sub.add_parser('hook', help='PreToolUse hook on stdin')
    push = sub.add_parser('pre-push', help='require passing suites for main, preview and tags')
    push.add_argument('remote', nargs='*')
    estimate_options(sub.add_parser('estimate', help='expected wait for the full suites of a commit'))
    clean = sub.add_parser('clean-remote', help='remove inactive remote caches')
    clean.add_argument('--days', type=int, help='override remote_cache_days')
    sub.add_parser('background', help='fill missing integration passes').add_argument('--repo', required=True)
    for name, text in (('migrate', 'rewrite the registry of a repository as version 2'),
                       ('compact-map', 'merge the map files of a repository into a few, by area')):
        rewrite = sub.add_parser(name, help=text)
        rewrite.add_argument('--repo', default='.')
        rewrite.add_argument('--preview', action='store_true')
    for action in ('install', 'uninstall'):
        targets = {'pre-push': f'{action} pre-push in a repository',
                   'background': f'{action} background in a repository'}
        if action == 'uninstall':
            targets['pre-commit'] = 'remove the block of the retired pre-commit check from a repository'
        for target, text in targets.items():
            config = sub.add_parser(f'{action}-{target}', help=text)
            config.add_argument('--repo', required=True)
            config.add_argument('--preview', action='store_true')
        config = sub.add_parser(action, help=f'{action} the client hook')
        config.add_argument('--client', choices=('claude', 'codex'), required=True)
        config.add_argument('--claude-settings', metavar='PATH')
        config.add_argument('--codex-home', metavar='DIR')
        config.add_argument('--preview', action='store_true')
    args = parser.parse_args(argv)
    if args.action in ('run', 'affected'):
        return run_or_affected(args, command, parser, original_argv)
    if command:
        parser.error(f'{args.action} takes no command')
    # Each command loads only the modules it needs, all of them before it starts: a gate that
    # runs for an hour must not pick up half of an update installed meanwhile.
    if args.action == 'hook':
        from .hook import cmd_hook
        return cmd_hook()
    if args.action == 'cleanup-done':
        from .tracker import cmd_cleanup_done
        return cmd_cleanup_done(args.command, args.baseline)
    if args.action == 'pre-push':
        from .release import cmd_pre_push
        return cmd_pre_push(args.remote[0] if args.remote else None)
    if args.action == 'background':
        from .background import cmd_background
        return cmd_background(args.repo)
    if args.action == 'clean-remote':
        from .remote_container import cmd_clean_remote
        return cmd_clean_remote(args.days)
    import subprocess
    action, _, hook = args.action.partition('-')
    try:
        if args.action in ('migrate', 'compact-map'):
            from .migrate import cmd_compact_map, cmd_migrate
            return (cmd_migrate if args.action == 'migrate' else cmd_compact_map)(args.repo, args.preview)
        if hook == 'background':
            from .background import cmd_background_configure
            return cmd_background_configure(action, args.repo, args.preview)
        if hook:
            from .release import cmd_hook_configure
            return cmd_hook_configure(hook, action, args.repo, args.preview)
        from .hook import cmd_configure
        return cmd_configure(action, args.client, args.claude_settings, args.codex_home, args.preview)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
        warn(str(exc))
        return 1

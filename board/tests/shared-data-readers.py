"""Run the installed skills' readers of the files a board writes, over the folders the environment
names, and print what each made of them (`unit/shared-data-readers.test.ts`)."""
import importlib.util
import json
import os
from pathlib import Path
import sys

sys.dont_write_bytecode = True
REPO = Path(__file__).resolve().parents[2]
SKILLS = REPO / 'skills/local'
sys.path[:0] = [str(SKILLS / 'lat/scripts'), str(SKILLS / 'lat/herdr-panel')]


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem.replace('-', '_'), path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    try:
        spec.loader.exec_module(module)
    except SystemExit:
        # `lat-unattended.py` runs on import: without its arguments it stops after its functions.
        pass
    return module


scripts = SKILLS / 'lat/scripts'
reaper = load(SKILLS / 'hcom-spawn/scripts/reaper.py')
watch = load(scripts / 'lat_watch.py')
proposals = load(SKILLS / 'task-proposal/scripts/task-proposal.py')
unattended = load(scripts / 'lat-unattended.py')
start = load(scripts / 'lat_unattended_start.py')
grants = load(SKILLS / 'lat/herdr-panel/grants.py')
preauth = load(scripts / 'lat_preauth.py')
ask = load(REPO / 'board/hooks/board-ask.py')

given = json.loads(os.environ['READERS'])
result = proposals.current(given['proposal'])
print(json.dumps(dict(
    reaper=sorted(reaper.read_hcom_pauses()),
    watcher=sorted(watch.paused(dict(session_id='s', client='claude', agent='luna'))),
    proposal=[result['status'], proposals.described(given['proposal'], result).splitlines()[0]],
    log=[line['kind'] for line in unattended.board_log()[1]],
    request=grants.board_request_problem('s', [], 'board-action:r1', 'board-form', given['version']),
    launch=start.launch_choice('luna'),
    writes=[entry.get('kind', entry.get('file')) for entry in preauth.board_writes_since(REPO, {})],
    answer=ask.answers_for([dict(question='Which?', options=[])], ask.read_json(Path(given['result']))),
), ensure_ascii=False))

"""Stand-in for `trash-put` in the vm tests: moves the file into the folder given first, under
a name that keeps its parent folder, and appends the call to FAKE_EVENTS. FAKE_TRASH_FAIL=1
makes it fail like a broken trash."""
import json
import os
import shutil
import sys
from pathlib import Path

folder, path = Path(sys.argv[1]), Path(sys.argv[2])
with open(os.environ['FAKE_EVENTS'], 'a') as events:
    events.write(json.dumps(['trash-put', str(path)]) + '\n')
if os.environ.get('FAKE_TRASH_FAIL') == '1':
    print('trash-put: cannot trash', file=sys.stderr)
    sys.exit(1)
shutil.move(str(path), str(folder / f'{path.parent.name}-{path.name}'))

"""Stand-in for the Android SDK's `avdmanager` on the simulated other host (see fake_ssh.py).

Accepts only `create avd -n NAME -k IMAGE -d DEVICE -p FOLDER` with JAVA_HOME (holding
bin/java), ANDROID_AVD_HOME and ANDROID_SDK_ROOT set, like vm calls it; reads the custom
hardware profile answer from stdin; writes FOLDER/config.ini and $ANDROID_AVD_HOME/NAME.ini
the way avdmanager does, and appends the call to FAKE_EVENTS. FAKE_AVDMANAGER_FAIL=1 fails
after writing half an AVD."""
import json
import os
import sys
from pathlib import Path

args = sys.argv[1:]
with open(os.environ['FAKE_EVENTS'], 'a') as events:
    events.write(json.dumps(['avdmanager', *args, {'JAVA_HOME': os.environ.get('JAVA_HOME'),
                                                   'ANDROID_AVD_HOME': os.environ.get('ANDROID_AVD_HOME')}]) + '\n')
if args[:2] != ['create', 'avd'] or len(args) != 10 or args[2::2] != ['-n', '-k', '-d', '-p']:
    print(f'fake avdmanager: unexpected call {args}', file=sys.stderr)
    sys.exit(2)
name, image, device, folder = args[3], args[5], args[7], Path(args[9])
java, home = os.environ.get('JAVA_HOME'), os.environ.get('ANDROID_AVD_HOME')
if not java or not Path(java, 'bin/java').exists():
    print('ERROR: JAVA_HOME is not set and no java command could be found', file=sys.stderr)
    sys.exit(1)
if not home or not os.environ.get('ANDROID_SDK_ROOT'):
    print('fake avdmanager: ANDROID_AVD_HOME / ANDROID_SDK_ROOT missing', file=sys.stderr)
    sys.exit(2)
sys.stdin.read()
folder.mkdir(parents=True)
sysdir = '/'.join(image.split(';')[1:]) + '/'
(folder / 'config.ini').write_text(f'AvdId={name}\nhw.ramSize=1536\nhw.cpu.ncore = 2\n'
                                   f'hw.device.name={device}\nimage.sysdir.1=system-images/{sysdir}\n'
                                   'disk.dataPartition.size=6442450944\n')
if os.environ.get('FAKE_AVDMANAGER_FAIL'):
    print('Error: fake failure half way', file=sys.stderr)
    sys.exit(1)
Path(home, f'{name}.ini').write_text(f'avd.ini.encoding=UTF-8\npath={folder}\ntarget=android-35\n')
print(f'Created AVD {name}')

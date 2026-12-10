"""host-guard's port-range test reads vm.py, so the gate registry must declare it (#848).

The real registry is copied into a temporary repo with stub files; suite-gate's own
fingerprint and selection run on that copy.
"""
import importlib.util
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[2]
GATE = REPO / 'skills/local/three-tier-testing/scripts/suite-gate.py'
SUITE_DIR = 'skills/local/host-guard'
VM_PY = 'skills/local/vm/scripts/vm.py'
RANGE_TEST = f'{SUITE_DIR}/tests/test_ssh_rules.py'


def load_gate():
    spec = importlib.util.spec_from_file_location('suite_gate', GATE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


gate = load_gate()


class HostGuardVmDependencyTests(unittest.TestCase):

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name) / 'repo'
        self.repo.mkdir()
        # The host's Git config and suite-gate state stay out of the test.
        env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1',
                   SUITE_GATE_STATE_DIR=str(Path(tmp.name) / 'state'))
        patch = mock.patch.dict(os.environ, env, clear=True)
        patch.start()
        self.addCleanup(patch.stop)
        shutil.copy(REPO / '.suite-gate.json', self.repo)
        shutil.copytree(REPO / '.suite-gate.d', self.repo / '.suite-gate.d')
        self.write(VM_PY, 'ANDROID_PORTS = range(5600, 5700, 2)\n')
        self.write(RANGE_TEST, '')
        subprocess.run(['git', 'init', '-q'], cwd=self.repo, check=True)

    def write(self, rel, text):
        path = self.repo / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def test_a_vm_port_change_changes_the_host_guard_suite_fingerprint(self):
        suites = gate.read_full_suites(gate.load_registry(self.repo))
        suite = next(s for s in suites if s['cwd'] == SUITE_DIR)
        # Without the key the whole repo is hashed, so the hash check alone would stay green.
        self.assertIn(VM_PY, suite.get('depends_on', []))

        def fingerprint():
            return gate.fingerprint(self.repo / SUITE_DIR, [suite['command']])['fingerprint']

        before = fingerprint()
        self.write(VM_PY, 'ANDROID_PORTS = range(5600, 5800, 2)\n')
        self.assertNotEqual(fingerprint(), before)

    def test_a_vm_script_change_selects_the_port_range_test(self):
        amap = gate.read_map(gate.load_registry(self.repo))
        selected, _ = gate.select_tests(self.repo, [VM_PY], amap)
        self.assertIn(RANGE_TEST, selected)


if __name__ == '__main__':
    unittest.main()

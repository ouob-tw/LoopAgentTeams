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


class RegistryCase(unittest.TestCase):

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


class HostGuardVmDependencyTests(RegistryCase):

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


class GateModuleDependencyTests(RegistryCase):
    """The gate's code is in gate/, so each module counts wherever suite-gate.py does (#1142)."""
    SCRIPTS = 'skills/local/three-tier-testing/scripts'
    MODULE = f'{SCRIPTS}/gate/release.py'

    def test_a_gate_module_change_changes_the_fingerprints_of_the_suites_that_use_it(self):
        self.write(self.MODULE, 'a = 1\n')
        suites = {s['cwd']: s for s in gate.read_full_suites(gate.load_registry(self.repo))}

        def fingerprint(cwd):
            (self.repo / cwd).mkdir(parents=True, exist_ok=True)
            return gate.fingerprint(self.repo / cwd, [suites[cwd]['command']])['fingerprint']

        before = {cwd: fingerprint(cwd) for cwd in ('scripts', 'skills/local/lat')}
        self.write(self.MODULE, 'a = 2\n')
        for cwd, was in before.items():
            with self.subTest(cwd):
                self.assertNotEqual(fingerprint(cwd), was)

    def test_a_gate_module_change_selects_the_tests_the_entry_selects(self):
        lat = {f'skills/local/lat/tests/{name}.py' for name in ('test_preauth', 'test_release_flow')}
        for path in (*lat, self.MODULE, f'{self.SCRIPTS}/suite-gate.py'):
            self.write(path, '')
        amap = gate.read_map(gate.load_registry(self.repo))
        module, entry = (set(gate.select_tests(self.repo, [path], amap)[0])
                         for path in (self.MODULE, f'{self.SCRIPTS}/suite-gate.py'))
        self.assertEqual(module, entry)
        self.assertLessEqual(lat, set(module))

    def test_the_browser_suite_outside_the_container_still_needs_chrome_and_node(self):
        registry = gate.load_registry(self.repo)
        suite = 'board/local-tests/browser'
        self.assertFalse(gate.suite_container_enabled(registry, suite))
        checks = [need['check'] for need in gate.remote_needs(registry, suite)]
        self.assertEqual(len(checks), 2)
        self.assertIn('google-chrome', checks[0])
        self.assertEqual(checks[1], 'command -v node')
        self.assertNotIn('remote_checks', registry)


if __name__ == '__main__':
    unittest.main()

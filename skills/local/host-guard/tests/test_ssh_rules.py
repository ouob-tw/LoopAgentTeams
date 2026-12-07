"""host-guard rules for vm hosts reached over ssh (ouob-tw/LoopAgentTeams-work#846).

The host index and the leases are fakes in a temporary VM_HOME; nothing connects anywhere.
"""
import json
import re
import unittest
from pathlib import Path

from hook_runner import guard
from test_vm_rules import LEASES, MACHINES, VmCase

HOSTS = {'generated_by': 'vm', 'hosts': {
    'lab': {'ssh': 'lab', 'vm_root': '/home/kiwi/vm',
            'limits': {'memory_gb': 23, 'cores': 16, 'disk_gb': 200},
            'kinds': ['android', 'windows'],
            'ssh_target': {'hostname': 'z.example', 'port': 1004, 'user': 'kiwi'}},
    'local': {'limits': {'memory_gb': 100, 'cores': 28}}}}
LAB_MACHINE = {'container': 'vm-labwin-1', 'memory_gb': 8, 'host': 'lab', 'folder': 'labwin',
               'ports': {'web': 18006, 'rdp': 13389, 'ssh': 12222}, 'ssh_host': 'lab-win'}
LAB_ANDROID = {'borrower': 'luna', 'human': False, 'purpose': 'test', 'kind': 'android',
               'avd': 'pixel', 'host': 'lab', 'cores': '8-11', 'port': 5602,
               'serial': 'emulator-5602', 'lease_id': '3f9c2a1b7d4e8f61', 'adb_port': 5702}
VM_PY = Path(__file__).resolve().parents[2] / 'vm/scripts/vm.py'


class SshCase(VmCase):
    """A controller with one local machine list plus a registered host `lab` that runs the
    machine `labwin` and a borrowed emulator `pixel`."""

    def setUp(self):
        super().setUp()
        machines = {'machines': {**MACHINES['machines'], 'labwin': LAB_MACHINE}}
        leases = {'leases': {**LEASES['leases'], 'android:pixel': LAB_ANDROID}}
        (self.root / 'machines.index.json').write_text(json.dumps(machines))
        (self.root / 'leases.json').write_text(json.dumps(leases))
        (self.root / 'hosts.index.json').write_text(json.dumps(HOSTS))

    def blocked_all(self, commands, text):
        for command in commands:
            with self.subTest(command=command):
                result = self.blocked(command, text)
                self.assertIn('vm.py', result.stderr)  # names the vm command to use

    def allowed_all(self, commands):
        for command in commands:
            with self.subTest(command=command):
                self.allowed(command)


class RemoteCommandTests(SshCase):

    def test_docker_power_actions_on_the_hosts_vm_containers_are_blocked(self):
        self.blocked_all([
            'ssh lab docker stop vm-labwin-1',
            "ssh lab 'docker restart vm-labwin-1'",
            'ssh -p 1004 kiwi@z.example docker kill vm-labwin-1',
            "ssh ssh://kiwi@z.example:1004 'sudo docker rm -f vm-labwin-1'",
            'ssh LAB "bash -c \'docker start vm-labwin-1\'"',
            'ssh -t lab -- docker update --restart always vm-labwin-1',
            'ssh lab docker compose stop vm-labwin-1',
            'timeout 30 ssh lab docker container stop vm-labwin-1',
            'bash -c "ssh lab docker stop vm-labwin-1"',
            'echo $(ssh lab docker stop vm-labwin-1)',
            'autossh -M 0 lab docker stop vm-labwin-1',
        ], 'on vm host `lab` over ssh')

    def test_the_message_names_the_machine(self):
        result = self.blocked('ssh lab docker stop vm-labwin-1', 'host VM `labwin`')
        self.assertIn('vm borrow', result.stderr)

    def test_docker_run_or_create_with_kvm_on_the_host_is_blocked(self):
        self.blocked_all(['ssh lab docker run -d --device=/dev/kvm img',
                          "ssh lab 'docker create --name vm-labwin-1 --device /dev/kvm img'"],
                         'vm add <machine> --host lab')

    def test_starting_an_emulator_on_the_host_is_blocked(self):
        self.blocked_all(["ssh lab '~/Android/Sdk/emulator/emulator -avd pixel -no-window'",
                          'ssh lab emulator @pixel',
                          'ssh lab /opt/sdk/emulator/qemu-system-x86_64 -avd pixel'],
                         'starts the Android emulator')

    def test_adb_reaching_an_emulator_or_a_lease_server_on_the_host_is_blocked(self):
        self.blocked_all([
            'ssh lab adb -s emulator-5602 shell',
            'ssh lab adb -e shell',
            'ssh lab adb -P 5702 devices',
            "ssh lab 'ANDROID_ADB_SERVER_PORT=5702 adb devices'",
            'ssh lab adb -P 5750 devices',  # a server port vm hands out next
            'ssh lab adb connect 127.0.0.1:5603',
            'ssh lab adb -s 127.0.0.1:5603 shell',
        ], 'vm adb android --avd')

    def test_compose_projects_under_the_hosts_vm_root_are_blocked(self):
        self.blocked_all(["ssh lab 'cd /home/kiwi/vm/labwin && docker compose up -d'",
                          'ssh lab docker compose -f /home/kiwi/vm/labwin/compose.yaml stop',
                          "ssh lab 'cd ~/vm/labwin && docker compose up -d'",
                          "ssh lab 'cd vm/labwin && docker compose down'",
                          'ssh lab docker compose -f vm/labwin/compose.yaml down'],
                         'the compose project in /home/kiwi/vm/labwin')
        self.allowed_all(["ssh lab 'cd /srv/app && docker compose up -d'",
                          "ssh lab 'cd /home/kiwi/vm/labwin && docker compose ps'"])

    def test_a_script_fed_on_stdin_is_checked(self):
        script = self.work / 'remote.sh'
        script.write_text('uptime\ndocker stop vm-labwin-1\n')
        self.blocked_all([
            "ssh lab bash <<'EOF'\ndocker stop vm-labwin-1\nEOF",
            'ssh lab <<EOF\nadb -s emulator-5602 shell\nEOF',
            f'ssh lab < {script}',
            f'ssh lab bash -s < {script}',
            "ssh lab bash -s <<< 'docker stop vm-labwin-1'",
        ], 'on vm host `lab` over ssh')

    def test_other_use_of_the_host_is_allowed(self):
        self.allowed_all([
            'ssh lab',
            'ssh lab uptime',
            'ssh lab docker ps',
            'ssh lab docker logs vm-labwin-1',
            'ssh lab docker stop some-other-container',
            'ssh lab docker stop vm-win-1',  # a local machine's container is not on lab
            'ssh lab adb devices',
            'ssh lab adb -s 192.168.1.5:5555 shell',
            "ssh lab 'emulator -list-avds'",
            'ssh lab avdmanager create avd -n p2 -k img',
            'ssh lab echo docker stop vm-labwin-1',
            "ssh lab cat <<'EOF' > /tmp/x\nhello\nEOF",
            "ssh lab ls; cat <<'EOF'\ndocker stop vm-labwin-1\nEOF",
            'ssh -n lab bash <<EOF\ndocker stop vm-labwin-1\nEOF',
            'ssh -f lab bash <<EOF\ndocker stop vm-labwin-1\nEOF',
            "cat > /tmp/n.md <<'EOF'\ndocker stop vm-labwin-1\nEOF\nssh lab",
            "ssh other bash <<'EOF'\ndocker stop vm-labwin-1\nEOF\nssh lab",
            'ssh lab adb -s 127.0.0.1:8080 shell',
            'scp lab:/tmp/x .',
        ])

    def test_other_hosts_are_not_checked(self):
        self.allowed_all(['ssh other docker stop vm-labwin-1',
                          'ssh -p 22 kiwi@z.example docker stop vm-labwin-1',
                          'ssh -F ~/vm/ssh/config lab-win shutdown /s'])


class ForwardTests(SshCase):

    def test_local_forwards_to_a_vm_port_on_the_host_are_blocked(self):
        self.blocked_all([
            'ssh -N -L 127.0.0.1:8006:127.0.0.1:18006 lab',
            'ssh -NL 9000:localhost:13389 lab',
            'ssh -L9000:[::1]:12222 lab',
            'ssh -L 9000/127.0.0.1/12222 lab',
            'ssh -L 9000:z.example:18006 lab',
            'ssh -L 9000:$TARGET:18006 lab',
            'ssh -o LocalForward="9000 127.0.0.1:18006" lab',
            'ssh -oLocalForward=9000:127.0.0.1:18006 lab',
            'ssh lab -N -L 9000:127.0.0.1:18006',
            'ssh -O forward -L 9000:127.0.0.1:18006 lab',
            'ssh -fN -p 1004 -L 9000:127.0.0.1:18006 kiwi@z.example',
            'autossh -M 0 -N -L 9000:127.0.0.1:18006 lab',
            'ssh -N -L 9000:127.0.0.1:5603 lab',  # the borrowed emulator's adb port
            'ssh -N -L 9000:127.0.0.1:5650 lab',  # an emulator port vm hands out
        ], 'vm tunnel')

    def test_the_message_names_the_port_and_machine(self):
        result = self.blocked('ssh -N -L 8006:127.0.0.1:18006 lab', 'port 18006')
        self.assertIn('`vm tunnel labwin`', result.stderr)

    def test_remote_forwards_onto_a_vm_port_on_the_host_are_blocked(self):
        self.blocked_all(['ssh -N -R 18006:localhost:80 lab',
                          'ssh -N -R 127.0.0.1:5702:localhost:80 lab',
                          'ssh -o RemoteForward="12222 localhost:22" lab'],
                         'makes the host listen on')

    def test_stdio_and_jump_forwards_to_a_vm_port_on_the_host_are_blocked(self):
        self.blocked_all(['ssh -W 127.0.0.1:12222 lab',
                          'ssh -J lab -p 12222 kiwi@127.0.0.1',
                          'ssh -J lab ssh://kiwi@localhost:13389',
                          'ssh -o ProxyJump=lab -p 12222 localhost'],
                         'vm tunnel')

    def test_forwarding_the_hosts_docker_socket_is_blocked(self):
        self.blocked('ssh -N -L 2375:/var/run/docker.sock lab', 'Docker socket')

    def test_dynamic_forwards_through_the_host_are_blocked(self):
        self.blocked_all(['ssh -D 1080 lab', 'ssh -ND1080 lab', 'ssh -o DynamicForward=1080 lab',
                          'ssh -fND 127.0.0.1:1080 -p 1004 kiwi@z.example',
                          'ssh lab -D 1080 -N'],
                         'dynamic (SOCKS) forward')

    def test_forwards_vm_does_not_manage_are_allowed(self):
        self.allowed_all([
            'ssh -N -L 9000:127.0.0.1:8080 lab',
            'ssh -N -L 9000:192.168.1.5:18006 lab',  # another machine on lab's network
            'ssh -N -R 9000:localhost:18006 lab',  # lab listens on 9000, not a vm port
            'ssh -N -R 1080 lab',
            'ssh -D 1080 other',
            'ssh -N -L 9000:127.0.0.1:18006 other',
            'ssh -J other -p 12222 kiwi@127.0.0.1',
            'ssh -G -D 1080 lab',
        ])


class HostIndexTests(SshCase):

    def test_without_a_host_index_ssh_is_not_checked(self):
        (self.root / 'hosts.index.json').unlink()
        self.allowed_all(['ssh -D 1080 lab', 'ssh lab docker stop vm-labwin-1'])

    def test_an_unreadable_host_index_reads_as_no_hosts(self):
        (self.root / 'hosts.index.json').write_text('{not json')
        self.allowed('ssh -D 1080 lab')

    def test_a_host_without_a_resolved_address_matches_by_alias(self):
        hosts = json.loads(json.dumps(HOSTS))
        del hosts['hosts']['lab']['ssh_target']
        (self.root / 'hosts.index.json').write_text(json.dumps(hosts))
        self.blocked('ssh -D 1080 lab', 'dynamic')
        self.allowed('ssh -D 1080 kiwi@z.example')

    def test_the_host_list_and_its_index_are_vm_state(self):
        for name in ('host.yaml', 'hosts.index.json'):
            with self.subTest(name=name):
                self.blocked(f'echo x > {self.root}/{name}', 'is vm state')
                result = self.hook({'tool_name': 'Write', 'cwd': str(self.work),
                                    'tool_input': {'file_path': str(self.root / name)}})
                self.assertEqual(result.returncode, 2)

    def test_the_port_ranges_match_vm(self):
        """VM_HOST_PORT_RANGES copies two constants of vm.py; they must not drift apart."""
        text = VM_PY.read_text()
        for name, (ports, _) in zip(('ANDROID_PORTS', 'ADB_SERVER_PORTS'),
                                    guard.VM_HOST_PORT_RANGES):
            match = re.search(rf'^{name} = range\((\d+), (\d+)', text, re.M)
            self.assertIsNotNone(match, name)
            self.assertEqual((ports.start, ports.stop), (int(match[1]), int(match[2])), name)


if __name__ == '__main__':
    unittest.main()

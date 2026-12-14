import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

LINT = Path(__file__).resolve().parents[1] / 'scripts/compose-lint.py'


class ComposeTests(unittest.TestCase):
    def lint(self, files, code):
        with tempfile.TemporaryDirectory() as tmp:
            for name, text in files.items():
                (Path(tmp) / name).write_text(text)
            result = subprocess.run([sys.executable, LINT, tmp], text=True, capture_output=True)
            self.assertEqual(result.returncode, code, result.stderr + result.stdout)
            return result.stdout

    def test_isolation_and_locations(self):
        output = self.lint({'docker-compose.test.yml': '', '.env.qa': '',
                            'compose.integration.yml': '''name: Bad
services:
  api:
    container_name: shared
    env_file: [.env]
    image: app:${TAG}
    environment:
      KEY:
      TOKEN: $TOKEN
    ports: ["8080:8080"]
networks:
  default:
    external: true
volumes:
  db: {name: shared}
'''}, 1)
        for number in (1, 4, 5, 6, 8, 9, 10, 13, 15):
            self.assertIn(f'compose.integration.yml:{number}:', output)
        for name in ('docker-compose.test.yml', '.env.qa'):
            self.assertIn(name, output)

    def test_independent_projects(self):
        self.lint({'compose.yml': 'services: {app: {env_file: .env}}',
                   '.env.example': '', '.env.e2e': '',
                   'compose.integration.yml': '''name: demo_integration
services:
  app:
    environment: [KEY=value]
    command: echo $$SHELL # $ignored
    ports: ["18080:8080"]
''', 'compose.e2e.yml': '''name: demo_e2e
services:
  app:
    env_file:
      - .env.e2e
    image: app:${TAG}
volumes:
  data:
    external: false
'''}, 0)

    def test_e2e_production_env_and_named_network(self):
        out = self.lint({'compose.e2e.yml': '''services:
  web:
    env_file:
      - path: ./.env
networks:
  default:
    name: prod
'''}, 1)
        for line in (1, 4, 7):
            self.assertIn(f'compose.e2e.yml:{line}:', out)

    def test_flow_and_block_environment(self):
        out = self.lint({'compose.integration.yml': '''name: demo_integration
services:
  app:
    environment:
      - FIRST
      - SECOND=
      - THIRD=literal
    image: "example#tag:$VERSION"
    command: |
      echo ${URL}
''', 'compose.e2e.yml': '''name: demo_e2e
services:
  app:
    env_file: [".env.test"]
'''}, 1)
        for line in (5, 6, 8, 10):
            self.assertIn(f'compose.integration.yml:{line}:', out)
        self.assertNotIn('compose.integration.yml:7:', out)
        self.assertIn('compose.e2e.yml:4:', out)

    def test_multiline_flow_and_compact_keys(self):
        out = self.lint({'compose.e2e.yml': '''name: demo_e2e
services:
  app:
    env_file: [
      .env
    ]
networks: {"default":{"external":true}}
'''}, 1)
        self.assertIn('compose.e2e.yml:5:', out)
        self.assertIn('compose.e2e.yml:7:', out)

    def test_literal_null_and_missing_value_differ(self):
        self.lint({'compose.integration.yml': '''name: demo_integration
services:
  app:
    environment: {MODE: "null", PASSWORD: ""}
'''}, 0)
        out = self.lint({'compose.integration.yml': '''name: demo_integration
services:
  app:
    environment: {MODE: null}
'''}, 1)
        self.assertIn('compose.integration.yml:4:', out)

    def test_bracket_in_plain_command_keeps_network_check(self):
        out = self.lint({'compose.e2e.yml': '''name: demo_e2e
services:
  app:
    command: echo [
networks:
  default:
    external: true
'''}, 1)
        self.assertIn('compose.e2e.yml:7:', out)

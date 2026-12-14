"""Run explicitly with unittest after both skills land, with ANTHROPIC_API_KEY injected."""
import json
import os
from pathlib import Path
import unittest
from urllib.request import Request, urlopen

NEXT = Path(__file__).resolve().parents[3]


class TokenBudget(unittest.TestCase):
    def test_anthropic_budgets(self):
        lat, spawn = [(NEXT / name / 'SKILL.md').read_text() for name in ('lat', 'hcom-spawn')]
        for content, budget in [(lat, 4000), (lat + '\n' + spawn, 8000)]:
            with self.subTest(budget=budget):
                body = dict(model='claude-sonnet-4-6', messages=[dict(role='user', content=content)])
                request = Request('https://api.anthropic.com/v1/messages/count_tokens',
                                  data=json.dumps(body).encode(),
                                  headers={'anthropic-version': '2023-06-01',
                                           'content-type': 'application/json',
                                           'x-api-key': os.environ['ANTHROPIC_API_KEY']})
                with urlopen(request, timeout=30) as response:
                    self.assertLessEqual(json.load(response)['input_tokens'], budget)

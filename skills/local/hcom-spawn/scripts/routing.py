"""Resolve a task once, before launching. Each route is a list of (model, effort) pairs. The models
and orders come from model_config.py: the skill's table with this host's settings over it."""
from functools import cache
import re

import model_config

TABLE = model_config.DEFAULTS  # for what settings cannot change: task names, efforts, reasons, scenarios
LEVELS = TABLE['efforts']
ROUTES = TABLE['routes']
VENDORS = ('codex', 'claude')  # the vendors the route table can pick a model from
PERMISSION = {'codex': '--yolo', 'claude': '--dangerously-skip-permissions',
              'antigravity': '--dangerously-skip-permissions'}
MODEL_ID = r'[A-Za-z0-9][A-Za-z0-9._:/-]*'
REASONS = TABLE['complex_reasons']


@cache
def settings():
    """The settings this command runs on, read once; `notices` is for its output."""
    return model_config.load()


def check_reason(task, reason):
    """backend-complex costs the most; dispatch must say which condition makes it complex."""
    if task == 'backend-complex' and reason not in REASONS:
        raise ValueError('backend-complex needs --complex-reason ' + '|'.join(REASONS)
                         + ' (3+ modules, data or interface change, cause unknown after one attempt);'
                         + ' otherwise use backend')


def client(model, vendor=None):
    if vendor == 'antigravity' and re.fullmatch(MODEL_ID, model):
        return vendor  # agy also runs Claude models under their own names
    known = 'claude' if model.startswith('claude-') else 'codex' if model.startswith('gpt-') else None
    if not re.fullmatch(MODEL_ID, model) or not (vendor or known):
        raise ValueError('Use a verified model ID and specify its --vendor')
    if vendor and known and known != vendor:
        raise ValueError('Model does not belong to the selected vendor')
    return known or vendor


def route(task, *, vendor=None, model=None, skill_model=None, effort=None, cap='xhigh',
          qa=None, unavailable=False):
    if task not in ROUTES or vendor and vendor not in PERMISSION:
        raise ValueError('Unknown task or vendor, see spawn.py plan --help')
    if vendor and vendor not in VENDORS and not model:
        raise ValueError(f'No route uses {vendor}. Name its model with --model')
    if qa:
        if task != 'qa' or qa not in TABLE['qa_sol']:
            raise ValueError('Use --qa only with qa and a listed authentication scenario')
        task = 'qa-sol'
    if not (vendor or model) and skill_model:
        models = settings().table['models']
        model = models.get(skill_model, skill_model)
        if model not in models.values():
            raise ValueError('Only a user --model may override the model table. --skill-model takes '
                             + ', '.join(models))
    if model:
        client(model, vendor)
        start = LEVELS.index(effort or 'medium')
        steps = [(model, level) for level in LEVELS[start:]]
    else:
        if unavailable and (task not in TABLE['unavailable'] or vendor == 'codex'):
            raise ValueError('Use --unavailable only for an unavailable analyst model')
        table = settings().table
        steps = [(table['models'][alias], level)
                 for alias, level in model_config.pairs(table, task, vendor, unavailable)]
        if effort:
            steps = steps[steps.index((steps[0][0], effort)):]
    limit = LEVELS.index(cap)
    if effort and LEVELS.index(effort) > limit:
        raise ValueError('Requested effort exceeds --cap')
    result = []
    for model_id, level in steps:
        step = (model_id, LEVELS[min(LEVELS.index(level), limit)])
        if step not in result:
            result.append(step)
        if LEVELS.index(level) >= limit and limit < len(LEVELS) - 1:
            break
    return result

#!/usr/bin/env python3
"""Host-wide full-suite gate.

The command line entry, and the module LAT, the skill installer and the release tool load by
path. The code is in gate/; loaded as a module, every name of it is available here, and setting
one here (a test's patch) sets it in the modules that use it.
"""
import gc
import hashlib
import importlib
import importlib.util
import os
from pathlib import Path
import sys
import types


def _load_package():
    """gate/ beside this file, under a name of its own: copies of the skill in several places
    may be loaded in one process, and `gate` is too common a name to claim."""
    folder = Path(os.path.abspath(__file__)).with_name('gate')
    name = 'suite_gate_' + hashlib.sha256(str(folder).encode()).hexdigest()[:12]
    if name not in sys.modules:
        spec = importlib.util.spec_from_file_location(name, folder / '__init__.py',
                                                      submodule_search_locations=[str(folder)])
        sys.modules[name] = importlib.util.module_from_spec(spec)
        try:
            spec.loader.exec_module(sys.modules[name])
        except BaseException:
            del sys.modules[name]
            raise
    return name


class _PublicNames(types.ModuleType):
    def __setattr__(self, name, value):
        super().__setattr__(name, value)
        for module in self.__dict__.get('_modules', ()):
            if name in module.__dict__ and not name.startswith('__'):
                setattr(module, name, value)


_package = _load_package()
if __name__ == '__main__':
    sys.exit(importlib.import_module(f'{_package}.cli').main())

_modules = [importlib.import_module(f'{_package}.{path.stem}')
            for path in sorted(Path(__file__).with_name('gate').glob('*.py')) if path.stem != '__init__']
for _module in _modules:
    globals().update({name: value for name, value in vars(_module).items() if not name.startswith('__')})
# Callers load this file by path and rarely list it in sys.modules, so it looks itself up.
for _self in gc.get_referrers(globals()):
    if isinstance(_self, types.ModuleType) and vars(_self) is globals():
        _self.__class__ = _PublicNames
        break

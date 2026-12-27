"""LAT 2 controller."""
import argparse
import importlib
from pathlib import Path
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    groups = parser.add_subparsers(required=True)
    for path in sorted(Path(__file__).resolve().parent.glob('lat_*.py')):
        register = getattr(importlib.import_module(path.stem), 'register', None)
        if register:
            register(groups)
    args = parser.parse_args()
    try:
        return args.func(args)
    except (ValueError, OSError) as error:
        parser.error(str(error))
    finally:
        import lat_scope
        lat_scope.flush()


if __name__ == '__main__':
    sys.exit(main())

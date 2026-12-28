"""Read HCOM event JSON lines before its pending-message footer."""
import json


def event_lines(output):
    for line in output.splitlines():
        line = line.strip()
        if line.startswith('────') or line == '[hcom]':
            break
        if line:
            yield line


def event_rows(output):
    return (json.loads(line) for line in event_lines(output))

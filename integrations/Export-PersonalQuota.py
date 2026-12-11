#!/usr/bin/env python3
"""Export only Claude Code's documented subscription rate-limit fields from statusLine stdin.
No network requests, model invocations, credential reads, or transcript reads.
Sidecar mode emits no stdout. Use --original-command-file to preserve an existing
statusLine command with exactly the same stdin, inherited stdout/stderr and exit code.
"""
import argparse
import datetime
import json
import math
import os
from pathlib import Path
import sys
import tempfile
import subprocess


def build_snapshot(payload, now=None):
    rate = payload.get('rate_limits') if isinstance(payload, dict) else None
    if not isinstance(rate, dict):
        return None
    windows = []
    for key, minutes in [('five_hour', 300), ('seven_day', 10080)]:
        value = rate.get(key)
        if not isinstance(value, dict):
            continue
        used, resets = value.get('used_percentage'), value.get('resets_at')
        if isinstance(used, bool) or not isinstance(used, (int, float)) or not math.isfinite(used) or not 0 <= used <= 100:
            continue
        stamp = None
        if isinstance(resets, (int, float)) and not isinstance(resets, bool) and math.isfinite(resets):
            try:
                stamp = datetime.datetime.fromtimestamp(resets, datetime.timezone.utc).isoformat().replace('+00:00', 'Z')
            except (ValueError, OverflowError, OSError):
                pass
        windows.append({'minutes': minutes, 'usedPercent': used, 'resetsAt': stamp})
    if not windows:
        return None  # Do not stamp an empty or gateway payload as fresh subscription data.
    observed = now or datetime.datetime.now(datetime.timezone.utc)
    return {'schema': 'agent-dialogue.personal-quota.v1', 'updatedAt': observed.isoformat().replace('+00:00', 'Z'), 'windows': windows}


def atomic_write(path, snapshot):
    path = Path(path).expanduser()
    path.parent.mkdir(parents=True, exist_ok=True)
    # statusLine can re-emit cached rate limits on cursor/UI changes. Without a
    # provider timestamp, an identical payload is not evidence of a new query.
    try:
        if path.stat().st_size <= 262144:
            previous = json.loads(path.read_text(encoding='utf-8'))
            if previous.get('schema') == snapshot.get('schema') and previous.get('windows') == snapshot.get('windows') and previous.get('updatedAt'):
                return
    except (OSError, ValueError, AttributeError):
        pass
    descriptor, temp = tempfile.mkstemp(prefix='.personal-quota-', suffix='.tmp', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'w', encoding='utf-8') as handle:
            json.dump(snapshot, handle, ensure_ascii=False)
            handle.write('\n')
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', default='~/.cache/agent-dialogue/personal-quota.json')
    parser.add_argument('--original-command-file', help='File containing the existing trusted statusLine shell command, unmodified')
    args = parser.parse_args()
    incoming = sys.stdin.buffer.read()
    try:
        if len(incoming) <= 262144:
            snapshot = build_snapshot(json.loads(incoming))
            if snapshot:
                atomic_write(args.output, snapshot)
    except (OSError, ValueError, TypeError):
        pass  # Observability must never break Claude's status line.
    if args.original_command_file:
        try:
            original = Path(args.original_command_file).expanduser().read_text(encoding='utf-8')
            # This is the user's pre-existing local command, not provider data.
            return subprocess.run(original, shell=True, input=incoming).returncode
        except OSError:
            print('Unable to run the saved original statusLine command.', file=sys.stderr)
            return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())

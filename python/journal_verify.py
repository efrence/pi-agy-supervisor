#!/usr/bin/env python3
"""Validate a pi-agy-fusion JSONL event journal without requiring Node."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def validate_journal(path: Path) -> list[str]:
    errors: list[str] = []
    if not path.exists():
        return [f"journal does not exist: {path}"]

    last_sequences: dict[str, int] = {}
    with path.open("r", encoding="utf-8") as handle:
        for line_number, line in enumerate(handle, start=1):
            stripped = line.strip()
            if not stripped:
                continue
            try:
                event = json.loads(stripped)
            except json.JSONDecodeError as exc:
                errors.append(f"line {line_number}: invalid JSON: {exc.msg}")
                continue
            event_id = event.get("eventId")
            worker_id = event.get("workerId")
            sequence = event.get("sequence")
            timestamp = event.get("timestamp")
            event_type = event.get("type")
            if not isinstance(event_id, str) or not event_id:
                errors.append(f"line {line_number}: missing eventId")
            if not isinstance(worker_id, str) or not worker_id:
                errors.append(f"line {line_number}: missing workerId")
            if not isinstance(sequence, int) or sequence < 1:
                errors.append(f"line {line_number}: sequence must be a positive integer")
            else:
                previous = last_sequences.get(worker_id, 0) if isinstance(worker_id, str) else 0
                if sequence <= previous:
                    errors.append(
                        f"line {line_number}: sequence {sequence} is not after previous sequence {previous}"
                    )
                if isinstance(worker_id, str):
                    last_sequences[worker_id] = sequence
            if not isinstance(timestamp, str) or not timestamp:
                errors.append(f"line {line_number}: missing timestamp")
            if not isinstance(event_type, str) or not event_type:
                errors.append(f"line {line_number}: missing type")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("journal", nargs="?", default=".pi-agy-fusion/events.jsonl")
    args = parser.parse_args()
    errors = validate_journal(Path(args.journal))
    if errors:
        for error in errors:
            print(error, file=sys.stderr)
        return 1
    print(f"journal ok: {args.journal}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

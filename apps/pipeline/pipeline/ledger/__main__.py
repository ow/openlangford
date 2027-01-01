"""Command line for the record ledger.

    uv run python -m pipeline.ledger census --output /tmp/record-census.json
    uv run python -m pipeline.ledger census --fixture tests/fixtures/ledger/pre_correction_corpus.json
    uv run python -m pipeline.ledger census --inventory ../../research/data-integrity/2026-10-18/canonical-official-motion-inventory-v2.json
    uv run python -m pipeline.ledger census --whole-minutes --inventory ../../research/data-integrity/2026-10-18/canonical-official-motion-inventory-v2.json

``census`` opens a read-only transaction on DATABASE_URL and writes nothing to the database.
``rebuild``, ``candidates``, ``decide`` and ``revert`` are documented in docs/record-ledger.md; they
only plan unless both --apply and RECORD_LEDGER_WRITES=1 are given.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from pipeline.ledger.census import run_census, summary_markdown
from pipeline.ledger.corpus import load_database, load_fixture, load_inventory, load_streets


def _corpus(args) -> dict:
    if args.fixture:
        return load_fixture(args.fixture)
    if args.inventory:
        return load_inventory(args.inventory, whole_minutes=args.whole_minutes)
    from pipeline.db import connect
    connection = connect()
    try:
        return load_database(connection, args.municipality_id, meeting_ids=getattr(args, "meeting", None))
    finally:
        connection.close()


def _write(path: str | None, report: dict) -> None:
    text = json.dumps(report, indent=2, default=str, ensure_ascii=False)
    if not path:
        return
    target = Path(path)
    if target.exists():
        raise SystemExit(f"{target} exists; choose a new file so an earlier report is never overwritten")
    target.write_text(text + "\n")
    print(f"Wrote {target}")


def census(args) -> int:
    report = run_census(_corpus(args), load_streets(), today=args.today, seed=args.seed, sample=args.sample)
    print(summary_markdown(report))
    _write(args.output, report)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m pipeline.ledger", description=__doc__.split("\n")[0])
    commands = parser.add_subparsers(dest="command", required=True)

    def source(sub):
        sub.add_argument("--municipality-id", type=int, default=1)
        sub.add_argument("--fixture", help="Read a JSON corpus instead of the database")
        sub.add_argument("--inventory", help="Read the parser's canonical motion inventory instead of the database")
        sub.add_argument("--whole-minutes", action="store_true",
                         help="With --inventory: join each document's blocks, so every heading sits over its motion")

    sub = commands.add_parser("census", help="Read-only reconciliation; no model, no writes")
    source(sub)
    sub.add_argument("--output", help="Write the full JSON report here (must not exist)")
    sub.add_argument("--today", help="YYYY-MM-DD the report is as of (default: today)")
    sub.add_argument("--seed", type=int, default=20270101, help="Seed for the hand-check samples")
    sub.add_argument("--sample", type=int, default=40)
    sub.set_defaults(run=census)

    from pipeline.ledger import store
    store.add_commands(commands, source, _corpus, _write)

    args = parser.parse_args(argv)
    return args.run(args)


if __name__ == "__main__":
    sys.exit(main())

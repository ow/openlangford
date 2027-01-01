"""Record ledger: atomic, cited claims about legislative decisions, derived by rule.

Nothing here calls a model or guesses. ``rules`` reads one motion or minutes passage;
``census`` reconciles decisions with matters, signed bylaws and properties without
writing; ``store`` keeps the derived rows in Postgres behind an explicit write flag.
See docs/record-ledger.md.
"""

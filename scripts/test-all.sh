#!/bin/sh
# Run every test file; exit non-zero if any fails.
cd "$(dirname "$0")/.." || exit 1
out=$(mktemp) || exit 1
trap 'rm -f "$out"' EXIT
fail=0
for t in test/*.test.mjs; do
  if node "$t" > "$out" 2>&1; then echo "ok   $t ($(tail -1 "$out"))"
  else echo "FAIL $t"; grep -E "BAD|Error|FAILED" "$out" | head -10; fail=1; fi
done
exit $fail

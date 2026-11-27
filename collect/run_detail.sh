#!/usr/bin/env bash
# Follow run_extract.sh: run extract_detail.py on whatever pass A has finished,
# until pass A is completely done. Nemotron first so the two passes don't share
# Gemini's per-minute quota. Run ONE copy (TaskStop can leave this loop alive).
cd "$(dirname "$0")/.."
export LLM_PREFER=${LLM_PREFER:-nvidia}
while :; do
  done_a=$(grep -c "ALL EXTRACT DONE" data/extract.log 2>/dev/null)
  python -u -I collect/extract_detail.py
  [ "$done_a" != "0" ] && break
  sleep 60
done
echo "DETAIL EXIT"

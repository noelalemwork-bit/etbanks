#!/usr/bin/env bash
# Pass A over the text reports now, then again once collect/ocr.py has finished so
# the picture-only reports are picked up. Writes "ALL EXTRACT DONE" for run_detail.sh.
cd "$(dirname "$0")/.."
python -u -I collect/extract.py
echo "EXTRACT (text) EXIT $?"
until grep -q "OCR EXIT" data/ocr.log 2>/dev/null; do sleep 60; done
python -u -I collect/extract.py --retry-weak
echo "EXTRACT (ocr) EXIT $?"
echo "ALL EXTRACT DONE"

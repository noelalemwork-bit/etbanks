#!/usr/bin/env bash
# Keep the live site in step with the background jobs: every 15 minutes upload a
# few more report PDFs to Cloudinary, then rebuild the database and push whatever
# changed to remote D1 (push_d1.py sends only changed report parts, and defers with
# exit 3 when today's D1 write budget would be crossed). Stops once the detail pass
# has exited, every PDF is hosted or marked too big, and D1 is up to date.
# Run ONE copy; log: data/publish.log.
cd "$(dirname "$0")/.."
while :; do
  echo "== $(date -u +%FT%TZ)"
  # PDF shrinking can take >1 GB on a big scan; on a squeezed box (2026-11-25: the
  # session reaper killed this loop at 1.8 GB free) skip uploads this cycle
  free_mb=$(powershell.exe -NoProfile -Command "[int]((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory/1024)" 2>/dev/null | tr -dc "0-9")
  if [ "${free_mb:-0}" -ge 3072 ]; then
    python -u -I collect/upload_pdfs.py --max 4 | tee /tmp/etbanks-up.$$
  else
    echo "   uploads skipped: ${free_mb:-?} MB free (< 3072)"; : > /tmp/etbanks-up.$$
  fi
  python -u -I collect/push_d1.py --remote --build | tee /tmp/etbanks-push.$$
  pushed=${PIPESTATUS[0]}
  detail_done=$(tail -1 data/detail.log | grep -c "DETAIL EXIT")
  if [ "$detail_done" = "1" ] && grep -q "PDFS DONE" /tmp/etbanks-up.$$ && grep -q "up to date" /tmp/etbanks-push.$$; then
    rm -f /tmp/etbanks-up.$$ /tmp/etbanks-push.$$
    echo "PUBLISH EXIT"; break
  fi
  [ "$pushed" = "3" ] && echo "   (deferred: D1 budget)"
  sleep 900
done

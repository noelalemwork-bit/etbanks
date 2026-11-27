"""Discovery pass that produced ../seeds.json (crawl bank sites + ESX mirror, verify each PDF with a ranged GET, pick logos).
Run order: crawl.py -> curated.py (hand-checked list) -> verify.py -> assemble.py. Kept for provenance; fetch_reports.py consumes seeds.json."""

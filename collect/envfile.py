"""Loads API keys from a .env file into os.environ (values already set in the
environment win). Looked for, in order: <repo>/.env, then the folder above the
repo (a shared .env for several projects). See .env.example for the variables."""
from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def load_env() -> Path | None:
    for p in (ROOT / ".env", ROOT.parent / ".env"):
        if p.exists():
            for line in p.read_text(encoding="utf-8").splitlines():
                if "=" in line and not line.lstrip().startswith("#"):
                    k, v = line.split("=", 1)
                    os.environ.setdefault(k.strip(), v.strip())
            return p
    return None

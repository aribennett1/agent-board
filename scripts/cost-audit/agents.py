#!/usr/bin/env python3
"""List bot agents: id -> profile name and profile keys (no secrets printed; values only for name/model-like keys).

No-example: this module runs read-only queries on the live telemetry DB when imported.
"""
import json
import os
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from costlib import AGENTS_DIR, arg, bot_names, connect, ts  # noqa: E402,F401


D = AGENTS_DIR
for d in sorted(os.listdir(D)):
    p = os.path.join(D, d, 'profile.json')
    if not os.path.exists(p):
        print(d, '(no profile)', sorted(os.listdir(os.path.join(D, d)))[:10])
        continue
    j = json.load(open(p))
    safe = {k: j[k] for k in j if k in ('name', 'model', 'harness', 'modelId', 'effort') or 'model' in k.lower()}
    print(d, safe, sorted(j.keys()))
    print('   files:', sorted(os.listdir(os.path.join(D, d)))[:15])

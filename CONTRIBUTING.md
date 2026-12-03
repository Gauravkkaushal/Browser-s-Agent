# Contributing to NetraShield

Thanks for helping. Please read the [central invariant](README.md#central-invariant) first: no change may let raw PII, credentials, raw DOM text or unredacted screenshots leave the device.

## Setup

```bash
npm ci --ignore-scripts
python -m venv .venv && source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -r server/requirements-dev.txt
cp .env.example .env                                   # add one model API key
npm run build && npm run server
```

Load `dist/` with **Load unpacked** on `chrome://extensions`.

## Before you open a PR

```bash
npm run lint && npm test && npm run build
ruff check . && python -m pytest server/tests -q
python scripts/check_gates.py
```

## Ground rules

- **Site knowledge lives in `server/knowledge.py` only.** The loop, planner, policy and verifier stay domain-agnostic (gate G2).
- **No placeholder or made-up output** in shipped code (gate G1). The cockpit renders only real bus events (G3).
- **Every new egress path** must go through the service worker and carry only sanitized payloads (G7).
- **New PII detectors** need positive and negative tests, including checksum edge cases.
- **Server logging** uses `server/logs.py` and never logs page content, observations or credentials.
- **Commits** use the imperative mood with a body that explains why.

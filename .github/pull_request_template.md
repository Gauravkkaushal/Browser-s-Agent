## What and why

<!-- Link the issue: Closes #123 -->

## Privacy check

- [ ] No new path sends page content, screenshots or credentials off the device without redaction
- [ ] No site names outside `server/knowledge.py`

## How it was tested

- [ ] `npm run lint`, `npm test`, `npm run build`
- [ ] `ruff check .`, `pytest server/tests`
- [ ] `python scripts/check_gates.py`
- [ ] Tried in Chrome on a fixture or real page

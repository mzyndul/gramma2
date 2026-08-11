---
name: update-docs
description: Refresh the README and CLAUDE.md after a change to the extension or server — regenerate the screenshots and reconcile the prose with what the code now does. Use after any change that alters the popup's appearance, adds or removes a user-visible feature, or changes defaults, endpoints or configuration.
---

# Updating the project docs

Two things go stale, and they fail differently. Screenshots go stale silently —
`tests/test_docs.py` catches that. Prose goes stale plausibly: it keeps
describing a UI that no longer exists, and nothing fails. That is what this
skill is for.

## 1. Regenerate the screenshots

The real server holds port 8555, and the script binds it so the popup screenshot
shows the documented address:

```bash
supervisorctl stop gramma2
source .venv/bin/activate
python3 tools/make_screenshots.py
supervisorctl start gramma2
```

Exit code 1 with a "Missing corrections" list means the flows asked for a
sentence that was never recorded. Re-run once with `--record` (needs Ollama
running), then check the newly recorded corrections read sensibly — a small
model sometimes returns something odd, and it would go straight into a
screenshot.

The script writes `tools/screenshots.lock`. Commit it alongside the PNGs or the
staleness test stays red.

**Look at every regenerated screenshot before committing.** The script cannot
tell a good frame from a bad one: it has previously produced a popup clipped at
the viewport edge, and a correction that added a stray bullet marker.

## 2. Reconcile the prose

Read the actual diff since the last docs update, then check each of these
against the code rather than against memory:

- **Feature list and "What Works Today"** — did anything become possible, or
  stop being possible?
- **"How It Works" and "Use it"** — these narrate clicks. UI changes break them
  first. They have described a "Local | Codex" toolbar, and a block-at-a-time
  review, long after both were gone.
- **Configuration table** — every `GRAMMA2_*` default must match
  `server/backends.py`.
- **Endpoints** — `server/app.py` is the source of truth.
- **Demo section** — one entry per screenshot, each saying what the image shows.
- **CLAUDE.md "Key Technical Decisions"** — add anything a future contributor
  would otherwise have to rediscover from the code.

Write for someone who has never seen the extension. Name things as the user
sees them, not as the code spells them.

## 3. Verify

```bash
./run_tests.sh
```

`tests/test_docs.py` checks the lock, that every image the README links to
exists, that images carry alt text, and that no screenshot is generated without
being shown. It cannot check whether a sentence is true — that part is on you.

Bump `extension/manifest.json` if the extension itself changed, per CLAUDE.md.

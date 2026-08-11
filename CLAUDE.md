# CLAUDE.md

## Project Overview
Gramma2 — an open-source browser writing assistant. Chrome extension (Manifest V3) + Python FastAPI server. User focuses a text input on any web page, clicks a floating icon, picks a model tab (any Ollama model they ticked in the popup, or Codex), and gets a corrected suggestion displayed in a popup for one-click replacement. Long text is reviewed progressively in sentence-aligned blocks.

## Environment Setup
- Python 3.13 or newer
- Always use venv — never install packages into system Python:
  ```bash
  cd /path/to/gramma2
  python3 -m venv .venv
  source .venv/bin/activate
  ```
- Dependencies: `pytest`, `pytest-playwright`, `fastapi`, `uvicorn[standard]`, `httpx`
- Browser: `playwright install chromium` (installs full Chromium, not just headless shell)

## Repo Workflow
- After every code edit, bump the extension version in [extension/manifest.json](extension/manifest.json) so the updated build is easy to identify after reload.

## Running Tests
Always activate venv first: `source .venv/bin/activate`

**Preferred method** — use `run_tests.sh` which handles killing port 8555 and venv activation:
```bash
# Full suite
./run_tests.sh

# Filtered run
./run_tests.sh -k "debug_toggle or debug_logs"
```

Manual alternative:
```bash
# Server unit tests
python3 -m pytest tests/test_server.py -v

# E2E tests (browser opens visibly — extensions require headed mode)
python3 -m pytest tests/test_e2e.py -v

# All tests
python3 -m pytest tests/ -v
```

The real server must not be running on port 8555 when running tests.

## Dependencies Policy
**Do NOT install additional packages or suggest installing external libraries.** All current development and testing needs are covered by the existing dependencies in `requirements.txt`. If a test or feature seems to need an extra library (e.g., xvfb, selenium, etc.), find a way to accomplish it with what is already available. Only suggest new dependencies if the user explicitly asks for something fundamentally impossible with the current stack.

## Key Technical Decisions
- **Server**: FastAPI + Uvicorn on port 8555, with in-memory LRU cache (SHA-256 keyed, 1h TTL)
- **LLM backends**: Ollama (local) or Codex CLI (optional, remote). Requests carry `backend` plus an optional `model`; the model applies to Ollama only and falls back to `GRAMMA2_OLLAMA_MODEL`. Codex uses `GRAMMA2_CODEX_MODEL`.
- **Model tabs**: `GET /models` proxies Ollama's `/api/tags`. The popup renders a checkbox per model and caches the list; the toolbar shows one tab per ticked model, then Codex. Nothing ticked means Codex only.
- **Reasoning models**: local calls send `think=false` — otherwise `response` comes back empty under `format=json` and only `thinking` is filled.
- **Startup validation**: Ollama must be reachable or server exits. Codex is checked but optional.
- **Extension**: Manifest V3, unpacked developer mode, loaded via `chrome://extensions`
- **CORS bypass**: Background service worker makes fetch to server (not content script directly)
- **Review UX**: Single suggestion with explicit accept/reject. Long text lists every sentence-aligned suggestion at once, accepted or skipped in any order — applying a block shifts the offsets of all later blocks, and an applied block is never read again, so order does not matter.
- **Inline diff**: token-level LCS over words, whitespace runs and single punctuation marks. `computeMinimalEdit()` cannot be reused for display — it trims a common prefix and suffix and returns one contiguous region, so two separate word changes collapse into one span. Display is independent of applying, which still goes through `splitEditAtFormattingBoundaries()`.
- **Styling**: `extension/styles.css` is token-driven and follows the host page via `prefers-color-scheme`. Add colours as tokens, never per element.
- **Docs**: `tools/make_screenshots.py` regenerates every README image from `demo/index.html` and writes `tools/screenshots.lock`; `tests/test_docs.py` fails when the inputs have moved since. Use the `update-docs` skill after any user-visible change.
- **Testing**: pytest-playwright with `launch_persistent_context` for Chrome extension loading

## Playwright + Chrome Extensions
- **MCP Playwright plugin is NOT suitable** for this project — it cannot load Chrome extensions (no custom browser launch args) and blocks `file://` URLs
- Must use **pytest-playwright** (Python) with `launch_persistent_context` and args:
  - `--load-extension=<path>` and `--disable-extensions-except=<path>`
  - `headless=False` is required — Chrome extensions don't work in headless mode
- For CI/headless: use `xvfb-run`
- **Timing pitfall**: When focus moves between elements, the icon briefly hides. Always use `expect(...).to_be_visible(timeout=2000)` before calling `bounding_box()` — never use `wait_for_timeout()` for this, as `bounding_box()` returns `None` on hidden elements

## Project Structure
```
gramma2/
├── server/           # FastAPI server (app, backends, cache, service)
├── extension/        # Chrome Manifest V3 extension
├── tests/            # Server unit tests + Playwright e2e tests
└── .venv/            # Python virtual environment (gitignored)
```

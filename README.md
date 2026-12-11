# Gramma2

<p align="center">
  <img src="assets/gramma2-readme.png" alt="Gramma2 icon" width="140" />
</p>

Local-first browser writing assistant built as a Chrome extension plus FastAPI server. Focus any text field, click the floating Gramma2 icon, pick a model, review the suggestion, and apply it only if you want it.

## Demo

Every screenshot below is generated from [`demo/index.html`](demo/index.html) by
[`tools/make_screenshots.py`](tools/make_screenshots.py). The suggestions are
verbatim output from a local `granite4:tiny-h`.

### Pick which models you want

Tick any model your Ollama has pulled. Each ticked model becomes its own tab.
The **API key** field above the list holds the key the server was started with;
**Test connection** checks the address and key and reports what the server can reach.

![Extension popup listing Ollama models with checkboxes](assets/popup-models.png)

### Choose a model per request

The toolbar shows one tab per ticked model, followed by Codex. Nothing is sent
until you pick one.

![Suggestion toolbar with granite4, qwen3.5 and Codex tabs](assets/model-tabs.png)

### Simple replace

Focus a field, pick a model, review the suggestion, and apply it.

![A short input with its corrected suggestion](assets/simple-replace.png)

### Replace a selection

Select part of a larger text and only that part is sent and replaced.

![One selected sentence and its correction](assets/selection-replace.png)

### Review a whole paragraph at once

Longer text is split into sentence-aligned suggestions, all listed together.
Accept or skip each one in whatever order you like, or apply the lot. Rows
appear straight away and fill in as the model answers, so a slow model shows
progress rather than a blank window.

![Four suggestions listed together, each showing its changes inline with accept and skip buttons](assets/progressive-review.png)

### Handle rich text safely

Rich-text fields are detected and use a conservative flow instead of flattening
your formatting.

![Rich text detected, offering apply options](assets/rich-text.png)

### Keep lists and paragraphs intact

After applying every block, the bold heading, the bullet list and the closing
paragraph are all still there.

![Corrected text with its heading, list and paragraph preserved](assets/bulk-apply.png)

## Experiment Status

Gramma2 is being published as a personal GitHub experiment.

- Stable enough for local use and hacking
- Tested on Linux with an unpacked Chrome extension workflow
- Still intentionally narrow in scope: local-first, developer-oriented, and not Chrome Web Store packaged

## Why This Exists

Gramma2 is an open-source Grammarly-style experiment with explicit review UX: you see the correction before anything is replaced. It runs local-first with Ollama, supports progressive review for longer text, and keeps the architecture simple enough to hack on.

## Features

- Floating Gramma2 icon on any focused text input, textarea, or contenteditable
- One tab per Ollama model you select, plus an optional Codex CLI backend — your choice per request
- Changes shown inline: deletions struck through, insertions highlighted, so you see what moved rather than two blocks of text to compare
- Single-suggestion review: see the correction, click to apply
- Long text listed in full: every sentence-aligned suggestion at once, accepted or skipped in any order
- Selection mode: select a portion of text to review just that part
- Follows the page's light or dark colour scheme
- In-memory LRU cache with TTL (avoids re-calling the LLM for repeated text)
- Works across iframes and frames
- Playwright end-to-end tests with real Chrome extension loading

## What Works Today

### Works well

- Standard `<input>` and `<textarea>` fields
- Basic `contenteditable` elements
- Long-text review, all suggestions listed at once
- Local Ollama models, selectable per request
- Fake backend for tests and demos
- Linux-based local development

### Works with caveats

- Rich-text editors (conservative replacement to avoid formatting damage)
- Codex backend (requires `codex` CLI install and authentication)
- Headed Playwright e2e on machines missing Chromium system libraries

### Out of scope

- Browser-internal privileged pages (`chrome://`, extensions page, etc.)
- Every complex editor framework (Slate, ProseMirror, etc.)
- Chrome Web Store packaging
- Non-Linux environments (may work but untested)

## How It Works

1. **Chrome extension** injects a floating Gramma2 icon next to any focused text input, textarea, or contenteditable element
2. Clicking the icon shows a toolbar with one tab per Ollama model you ticked in the popup, plus **Codex** (via the `codex` CLI)
3. The extension sends the text, with your API key, to a local Python server (`localhost:8555`) via the background service worker
4. The server calls the chosen LLM backend and returns a corrected suggestion
5. Review the change — deletions struck through, insertions highlighted — and click to apply it

For longer text the extension splits the input into sentence-aligned blocks and
lists every suggestion together, so you can work through them in any order.

## Quick Start

### Prerequisites

- Python 3.13 or newer
- [Ollama](https://ollama.com/) running locally
- Google Chrome or Chromium
- Linux (primary supported OS)

### Install

```bash
git clone https://github.com/mzyndul/gramma2.git
cd gramma2
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
playwright install chromium
playwright install-deps chromium  # system libraries for Chromium
```

### Pull an Ollama model

```bash
ollama pull granite4:tiny-h
```

### Start the server

The server only answers requests that carry a shared key, so web pages you
visit cannot use it. Generate one, then start the server with it:

```bash
source .venv/bin/activate
export GRAMMA2_API_KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
echo "$GRAMMA2_API_KEY"   # paste this into the extension popup
python3 -m server.main
```

The server refuses to start without `GRAMMA2_API_KEY` (at least 16 characters).
It then validates that Ollama is reachable and the model is loaded before accepting requests. If Ollama is not running, the server exits with a clear error message. Codex CLI is checked but treated as optional.

This key is Gramma2's own, not an OpenAI key. Gramma2 does not call the OpenAI API directly: the Codex option shells out to your locally installed, already authenticated `codex` command-line tool, to reuse an existing Codex CLI subscription or login flow instead of adding direct API billing to this project.

### Load the extension

1. Open `chrome://extensions` in Chrome
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select the `extension/` directory
4. Click the Gramma2 toolbar icon, paste the server's key into **API key**, and click **Test connection** — it should say *Connected*
5. Refresh the target page after loading the extension

This is an unpacked developer extension. It is not yet available on the Chrome Web Store.

### Use it

1. Focus any text input on any web page
2. Click the floating Gramma2 icon
3. Pick a model tab from the toolbar
4. Click the suggestion to replace your text — or, for longer text, accept the
   suggestions you want from the list

After first use, a regenerate button appears in the toolbar to re-run with the last used model.

## Current UX Behavior

- Plain `<input>` and `<textarea>` fields use the straightforward suggestion-and-apply flow.
- Long text switches to a list of every suggestion, each accepted or skipped independently.
- Whole-field rich-text edits use a conservative fallback flow instead of silently flattening formatting.
- Single-block rich selections try block-local replacement to keep surrounding structure intact.
- Multi-block rich selections prefer safe fallback behavior over destructive auto-apply.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `GRAMMA2_API_KEY` | *(none — required)* | Shared key every request must carry in the `X-Gramma2-Key` header; paste the same value into the popup |
| `GRAMMA2_ALLOWED_HOSTS` | `127.0.0.1,localhost` | Host names the server answers to; anything else is rejected, which stops DNS-rebinding attacks |
| `GRAMMA2_OLLAMA_MODEL` | `granite4:tiny-h` | Fallback Ollama model, used when a request does not name one |
| `GRAMMA2_CODEX_MODEL` | `gpt-5.6-sol` | Codex CLI model name |
| `GRAMMA2_OLLAMA_URL` | `http://localhost:11434` | Ollama API URL |
| `GRAMMA2_DEBUG_LOG` | *(off)* | `1` writes every request, including the full text you checked, to JSONL files |
| `GRAMMA2_DEBUG_LOG_DIR` | `logs` | Where those debug files go |

## Security

The server runs on your machine and can start the `codex` agent, so it is built
on the assumption that both web pages and the text you check may be hostile:

- **Every request needs the API key.** Without it the server answers `401`, so
  a web page cannot call it even though it listens on `localhost`. There are no
  CORS headers: the extension calls from its service worker and popup, which do
  not need them.
- **Only local host names are accepted**, which blocks DNS rebinding.
- **Codex runs without tools.** The text comes from whatever page you are on and
  can contain instructions aimed at the model. Codex is started with
  `--sandbox read-only`, without your `~/.codex` config (so no MCP servers or
  plugins), with its shell, browser and other tools disabled, in an empty
  temporary directory. It can only answer with text.
- **Request sizes are capped**, and at most three Codex processes run at once.
- **Debug logs contain everything you checked.** Leave `GRAMMA2_DEBUG_LOG` off
  unless you are debugging.

## Backends

| Backend | Speed per sentence | Quality | Requires |
|---|---|---|---|
| **Local** (Ollama) | 0.5-3s, depending on model size | Good for grammar fixes | Ollama running locally |
| **Codex** (CLI) | ~13s | Excellent | `codex` CLI installed + authenticated |
| **Fake** | Instant | N/A (`Fixed: ...` test stub) | Nothing (used in tests) |

Local speed follows model size closely. Measured on one machine, on a loaded
model, one sentence per request:

| Model | Parameters | Time |
|---|---|---|
| `granite4:tiny-h` | 6.9B | 0.5s |
| `hf.co/mitkox/FastContext-1.0-4B-RL-...` | 4B | 0.9s |
| `qwen3.5:9b` | 9.7B | 2.4s |
| `SpeakLeash/bielik-11b-v3.0-instruct` | 11.2B | 2.7s |

Your numbers will differ with hardware. The first request after Ollama loads a
model is slower, and long text is reviewed a block at a time, so the wait you
notice is roughly one block rather than the whole passage.

Codex requests are executed through the local `codex` CLI, not through direct API calls from Gramma2 itself. If Codex CLI is not installed, the server starts normally with a notice. Requests to the codex backend will return an error; pick an Ollama model instead.

## Choosing which models appear

The suggestion toolbar shows one tab per Ollama model you tick in the extension
popup, followed by Codex. Nothing is ticked by default, so Codex is the only tab
until you choose otherwise.

The popup reads the list from the server's `GET /models`, which proxies Ollama's
`/api/tags`. It caches the last successful list, so the checkboxes survive a
server restart; the refresh button forces a refetch. A model you selected and
later removed with `ollama rm` is shown struck through rather than dropped.

Tab labels are kept as short as stays unambiguous, with the full name as a
tooltip. The server tries the short form (registry path, tag and everything
after the first `-` removed), then the tag-stripped form, then the full name,
growing a label only where it would otherwise collide:

| Model | Label |
|---|---|
| `SpeakLeash/bielik-11b-v3.0-instruct:Q6_K` | `bielik` |
| `hf.co/mitkox/FastContext-1.0-4B-RL-Q4_K_M-GGUF:latest` | `FastContext` |
| `granite3.1-dense:2b` | `granite3.1` |
| `qwen3.5-cc:latest`, `qwen3.5:9b` | `qwen3.5-cc`, `qwen3.5` |
| `gemma:7b`, `gemma:latest` | `gemma:7b`, `gemma:latest` |

Ollama's own `family` metadata is deliberately not used: it names the base
architecture, so Bielik would show as `llama` and FastContext as `qwen3`.

With more tabs than fit, the toolbar scrolls sideways and the regenerate button
stays pinned to the right.

Local requests send `think=false`. Reasoning models otherwise put everything in
`thinking` and leave `response` empty under `format=json`; if one still returns
nothing, the error names the model so you know which tab to untick.

## Development Workflow

- Run the server locally with `python3 -m server.main` or under supervisor.
- Load the extension unpacked from `extension/` in `chrome://extensions`.
- After changing extension files, reload the unpacked extension and refresh the target page.
- Prefer the repository test wrapper, `./run_tests.sh`, for local test runs.
- After a change that alters how the extension looks, regenerate the README screenshots:
  `supervisorctl stop gramma2 && python3 tools/make_screenshots.py && supervisorctl start gramma2`.
  Look at each regenerated image before committing — the script cannot tell a good frame from a bad one.
- `tests/test_docs.py` fails when the screenshots are older than the code that produced them, and
  checks that every image the README links to exists.

## Running Tests

```bash
# Full suite
./run_tests.sh

# Focused run with normal pytest filters/selectors passed through
./run_tests.sh -k "slack_like or rich_"
```

`run_tests.sh` activates the virtualenv, kills anything already bound to port `8555`, and then runs the test suite with any extra pytest arguments forwarded through.

For CI or headless environments:

```bash
sudo apt-get install -y xvfb
xvfb-run ./run_tests.sh -k "test_e2e"
```

### Troubleshooting

- **Start with Test connection** in the popup. It names the problem: server not reachable at that address, key rejected, server started without a key, host name refused, or Ollama down while the server itself is fine.
- **"Server refused the host name"**: The server only answers to `localhost` and `127.0.0.1`. Use one of those in **Server address**, or list your host name in `GRAMMA2_ALLOWED_HOSTS`.
- **"API key rejected" in the overlay or popup**: The key in the popup does not match the server's `GRAMMA2_API_KEY`. Paste it again; under supervisor, check the `environment=` line.
- **Server exits with "GRAMMA2_API_KEY is not set"**: Generate a key as shown in [Start the server](#start-the-server) and export it, or add it to the supervisor config.
- **Server error 500**: Check `logs/gramma2_err.log` first. Prompt-formatting issues, backend failures, and missing CLI dependencies will show up there.
- **Ollama unavailable**: Verify `ollama serve` is running and the configured model is pulled.
- **Codex backend errors**: Confirm `codex --version` works in the same shell environment the server uses.
- **Browser window required**: E2e tests need headed Chromium — extensions don't work in headless mode
- **Missing Chromium libraries**: Run `playwright install-deps chromium`
- **Extension changes not visible**: Reload the unpacked extension in `chrome://extensions` and refresh the page before retesting

## Running with supervisor (optional)

To keep the server running in the background:

```ini
[program:gramma2]
command=/path/to/gramma2/.venv/bin/python3 -m server.main
directory=/path/to/gramma2
user=<your-username>
autostart=true
autorestart=true
stdout_logfile=/path/to/gramma2/logs/gramma2.log
stderr_logfile=/path/to/gramma2/logs/gramma2_err.log
environment=HOME="/home/<your-username>",PATH="<path-to-node-bin>:<path-to-codex-bin>:/usr/local/bin:/usr/bin:/bin",GRAMMA2_API_KEY="<your-key>"
```

Make sure `PATH` includes directories for `node` and `codex` if you use the Codex backend. The config file holds the key, so keep it readable only by you (`chmod 600`). Create the `logs/` directory first (`mkdir -p logs`), then:

```bash
supervisorctl reread && supervisorctl update
```

## Architecture

### Project Structure

```
gramma2/
├── server/           # FastAPI server, backends, cache, and prompt template
│   ├── app.py        # FastAPI routes
│   ├── main.py       # Uvicorn entrypoint + startup validation
│   ├── service.py    # Request orchestration + cache
│   ├── backends.py   # Ollama / Codex / fake backends
│   ├── security.py   # API key, allowed hosts, request size limits
│   ├── cache.py      # In-memory LRU cache with TTL
│   └── prompt.py     # LLM prompt template
├── extension/        # Chrome Manifest V3 extension
│   ├── manifest.json
│   ├── content.js    # Icon, toolbar, popup, review UX
│   ├── background.js # Service worker (proxies requests to server)
│   ├── popup.html    # Extension popup: toggles, server address, API key, model list
│   ├── popup.js
│   ├── tokens.css    # Colour palette shared by the overlay and the popup
│   └── styles.css
├── tests/            # Server unit tests + Playwright e2e tests
│   ├── test_server.py
│   ├── test_e2e.py
│   ├── test_docs.py  # Guards the README against drifting from the code
│   ├── conftest.py
│   └── test_page.html
├── demo/             # Styled demo page used for the README screenshots
├── tools/            # make_screenshots.py, its recorded corrections, and the input lock
└── requirements.txt
```

### Data Flow

```
Content script -> Background service worker -> FastAPI server (:8555)
  -> LRU cache check -> Ollama or Codex backend -> suggestion returned
  -> popup displayed -> user clicks to accept/reject
```

### Key Design Decisions

- **Manifest V3 service worker** proxies requests, so the server needs no CORS headers and web pages cannot read its responses
- **Shared API key** on every request, compared in constant time; the server fails closed when none is configured
- **Codex as a plain model call**: read-only sandbox, user config ignored, every tool feature disabled, empty working directory
- **In-memory LRU cache** with SHA-256 keys (text + backend + model + prompt version) and 1-hour TTL
- **Long-text review** splits the input into sentence-aligned blocks and lists every suggestion at once; applying one shifts the offsets of the blocks after it, so they can be decided in any order
- **Inline diff** is computed per word, so you see which words changed rather than two versions to compare; it is presentation only, and applying still uses the raw suggestion
- **One palette** in `extension/tokens.css`, shared by the overlay and the settings popup, following the host page's light or dark scheme
- **Rich-text replacement** is intentionally conservative — auto-apply is withheld on rich contenteditable to avoid formatting damage
- **Startup validation** requires Ollama to be reachable; Codex is optional

## Supported Environment

- **OS**: Linux (tested on Ubuntu)
- **Python**: 3.13 or newer (CI runs 3.13, developed on 3.14)
- **Browser**: Chrome / Chromium

Other environments may work but are not tested.

## Known Limitations

- Not all browser surfaces are supported — browser-privileged pages are out of scope
- Some complex editors (Slate, ProseMirror, etc.) may behave differently
- Quality depends on the chosen LLM backend and model
- Long-text latency depends on model speed and text length
- Rich-text editing is intentionally conservative to avoid destructive edits
- Local setup may require extra system libraries for Chromium/Playwright

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).

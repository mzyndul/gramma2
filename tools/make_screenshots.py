#!/usr/bin/env python3
"""Generate the README screenshots by driving the demo page with the extension.

Deliberately standalone rather than a pytest module:

- The canned corrections below would collide with the e2e tests, which assert the
  mock's "Fixed: <text>" output for some of the same sentences.
- There is no pytest config to exclude a screenshot module from `pytest tests/`,
  so it would run — slowly, writing files — on every ./run_tests.sh.

Usage:
    python3 tools/make_screenshots.py            # offline, from recorded corrections
    python3 tools/make_screenshots.py --record   # refresh corrections from real Ollama

Recorded corrections are verbatim output from the local model, so the screenshots
show genuine results while staying reproducible.
"""

import argparse
import json
import shutil
import socket
import sys
import tempfile
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))

CORRECTIONS_FILE = Path(__file__).resolve().parent / "demo_corrections.json"
LOCK_FILE = Path(__file__).resolve().parent / "screenshots.lock"

# Everything that changes how the screenshots look. manifest.json is left out
# on purpose: its version bumps on every edit and would make the lock stale
# without anything visual having moved.
SCREENSHOT_INPUTS = [
    "extension/content.js",
    "extension/styles.css",
    "extension/tokens.css",
    "extension/popup.html",
    "extension/popup.js",
    "demo/index.html",
    "tools/make_screenshots.py",
    "tools/demo_corrections.json",
]


def input_hashes(repo=None):
    """Hash each input that affects how the screenshots look.

    A content hash rather than git history: CI checks out shallow, so `git log`
    on a path returns nothing there.
    """
    import hashlib

    root = Path(repo) if repo else REPO
    out = {}
    for rel in SCREENSHOT_INPUTS:
        path = root / rel
        digest = hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else "missing"
        out[rel] = digest
    return out


def write_lock():
    LOCK_FILE.write_text(
        json.dumps({"inputs": input_hashes()}, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    print(f"  wrote {LOCK_FILE.name}")
OUT_DIR = REPO / "assets"
EXTENSION = REPO / "extension"

# Models the popup and toolbar advertise. Mirrors a realistic local Ollama.
DEMO_MODELS = [
    {"name": "SpeakLeash/bielik-11b-v3.0-instruct:Q6_K", "label": "bielik"},
    {"name": "granite4:tiny-h", "label": "granite4"},
    {"name": "qwen3.5:9b", "label": "qwen3.5"},
]
TAB_MODELS = ["granite4:tiny-h", "qwen3.5:9b"]
VIEWPORT = {"width": 1180, "height": 900}


class Corrections:
    """Exact-match corrections, optionally topped up from a live Ollama."""

    def __init__(self, record: bool):
        self.record = record
        self.data = {}
        if CORRECTIONS_FILE.exists():
            self.data = json.loads(CORRECTIONS_FILE.read_text(encoding="utf-8"))
        self.missing = []

    def get(self, text: str) -> str:
        key = text.strip()
        if key in self.data:
            return self.data[key]
        if self.record:
            from server.backends import call_local

            suggestion = call_local(key, model="granite4:tiny-h")
            self.data[key] = suggestion
            print(f"  recorded: {key[:60]}")
            return suggestion
        self.missing.append(key)
        # Loud rather than silently pretty: a gap must be visible in the shot.
        return f"[NO RECORDED CORRECTION] {key}"

    def save(self):
        if self.record:
            CORRECTIONS_FILE.write_text(
                json.dumps(self.data, indent=2, ensure_ascii=False) + "\n",
                encoding="utf-8",
            )
            print(f"wrote {len(self.data)} corrections to {CORRECTIONS_FILE}")


def make_handler(corrections: Corrections):
    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(REPO), **kwargs)

        def log_message(self, *args):
            pass

        def _send(self, payload, status=200):
            body = json.dumps(payload).encode()
            # No CORS headers, like the real server: the extension does not need them.
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/models":
                self._send({"models": DEMO_MODELS, "codex_available": True})
                return
            super().do_GET()

        def do_POST(self):
            length = int(self.headers.get("Content-Length", 0))
            data = json.loads(self.rfile.read(length) or b"{}")
            if self.path == "/improve":
                self._send({"suggestions": [corrections.get(data.get("text", ""))]})
            elif self.path == "/improve-batch":
                self._send({"results": [
                    {"original": s, "suggestion": corrections.get(s)}
                    for s in data.get("sentences", [])
                ]})
            else:
                self._send({"ok": True})

    return Handler


def free_port():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def extension_id(context):
    """Same wait as the test fixture: the worker may not be registered yet."""
    import time

    deadline = time.monotonic() + 30
    while True:
        for sw in context.service_workers:
            if sw.url.startswith("chrome-extension://") and "background.js" in sw.url:
                return sw.url.split("/")[2]
        if time.monotonic() >= deadline:
            break
        try:
            context.wait_for_event("serviceworker", timeout=2000)
        except Exception:
            pass
    raise RuntimeError("could not discover the extension id")


def seed_storage(context, ext_id, server):
    page = context.new_page()
    page.goto(f"chrome-extension://{ext_id}/popup.html")
    page.wait_for_load_state("domcontentloaded")
    page.evaluate(
        "v => chrome.storage.local.set(v)",
        {
            "serverAddress": server,
            # Any value: the demo server does not check it, but the popup shot
            # should show the field filled in, as it is in real use.
            "apiKey": "demo-api-key-0123456789",
            "enabled": True,
            "debugEnabled": False,
            "enabledModels": TAB_MODELS,
            "cachedModels": DEMO_MODELS,
            "cachedCodexAvailable": True,
            "modelsFetchedAt": 1755000000000,
        },
    )
    page.wait_for_timeout(300)
    page.close()


def shot(page, name, *locators, pad=16):
    """Screenshot the union of some elements' boxes, padded."""
    boxes = [loc.bounding_box() for loc in locators]
    boxes = [b for b in boxes if b]
    if not boxes:
        raise RuntimeError(f"{name}: nothing to capture")
    # bounding_box() is viewport-relative but a full_page clip is page-relative,
    # so on a scrolled page the clip would land somewhere else entirely.
    scroll = page.evaluate("() => ({x: window.scrollX, y: window.scrollY})")
    boxes = [{**b, "x": b["x"] + scroll["x"], "y": b["y"] + scroll["y"]} for b in boxes]
    left = min(b["x"] for b in boxes) - pad
    top = min(b["y"] for b in boxes) - pad
    right = max(b["x"] + b["width"] for b in boxes) + pad
    bottom = max(b["y"] + b["height"] for b in boxes) + pad
    OUT_DIR.mkdir(exist_ok=True)
    page.screenshot(
        path=str(OUT_DIR / f"{name}.png"),
        full_page=True,
        clip={
            "x": max(left, 0),
            "y": max(top, 0),
            "width": right - max(left, 0),
            "height": bottom - max(top, 0),
        },
    )
    print(f"  wrote assets/{name}.png")


def open_toolbar(page, selector):
    """Focus a field and open the suggestion toolbar over it."""
    page.click(selector)
    icon = page.locator(".gramma2-icon")
    expect(icon).to_be_visible(timeout=5000)
    icon.click()
    expect(page.locator(".gramma2-popup")).to_be_visible(timeout=5000)


def pick_model(page, label="granite4"):
    tab = page.locator(".gramma2-tab:not(.gramma2-tab-regen)", has_text=label)
    expect(tab).to_be_visible(timeout=5000)
    tab.click()


def select_sentence(page, element_id, needle):
    """Select the substring `needle` inside a contenteditable."""
    page.evaluate(
        """([id, needle]) => {
            const el = document.getElementById(id);
            el.focus();
            const node = el.firstChild;
            const start = node.textContent.indexOf(needle);
            const range = document.createRange();
            range.setStart(node, start);
            range.setEnd(node, start + needle.length);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
        }""",
        [element_id, needle],
    )
    page.wait_for_timeout(200)


def capture_popup(context, ext_id):
    page = context.new_page()
    page.set_viewport_size({"width": 320, "height": 560})
    page.goto(f"chrome-extension://{ext_id}/popup.html")
    expect(page.locator(".model-row").first).to_be_visible(timeout=5000)
    # Show a passed connection test: it is what a user checks after setup.
    page.locator("#test-connection").click()
    expect(page.locator("#test-result")).to_have_attribute("data-level", "ok", timeout=5000)
    page.mouse.move(0, 0)  # leave the button in its resting state, not hovered
    page.locator("#test-connection").blur()
    page.wait_for_timeout(400)
    OUT_DIR.mkdir(exist_ok=True)
    height = page.evaluate("Math.ceil(document.body.getBoundingClientRect().height) + 24")
    page.set_viewport_size({"width": 320, "height": height})
    page.wait_for_timeout(150)
    page.screenshot(path=str(OUT_DIR / "popup-models.png"))
    print("  wrote assets/popup-models.png")
    page.close()


def capture_scenarios(context, demo_url):
    page = context.new_page()
    page.set_viewport_size(VIEWPORT)
    page.set_default_timeout(10000)
    page.goto(demo_url)
    page.wait_for_timeout(500)

    popup = page.locator(".gramma2-popup")

    # Model tabs — the toolbar before any model is picked.
    open_toolbar(page, "#demo-input")
    shot(page, "model-tabs", page.locator("#demo-input"), popup)

    # Short text, whole field.
    pick_model(page)
    expect(page.locator(".gramma2-suggestion")).to_be_visible(timeout=15000)
    shot(page, "simple-replace", page.locator("#demo-input"), popup)
    page.keyboard.press("Escape")
    page.click("header")

    # Selection: only the chosen sentence travels.
    select_sentence(page, "demo-selection", "The release notes was written last week.")
    icon = page.locator(".gramma2-icon")
    expect(icon).to_be_visible(timeout=5000)
    icon.click()
    expect(popup).to_be_visible(timeout=5000)
    pick_model(page)
    expect(page.locator(".gramma2-suggestion")).to_be_visible(timeout=15000)
    shot(page, "selection-replace", page.locator("#demo-selection"), popup)
    page.keyboard.press("Escape")
    page.click("header")

    # Long text, block by block.
    open_toolbar(page, "#demo-progressive")
    pick_model(page)
    expect(popup.locator(".gramma2-block-apply").first).to_be_visible(timeout=20000)
    page.wait_for_timeout(2500)
    shot(page, "progressive-review", page.locator("#demo-progressive"), popup)
    page.keyboard.press("Escape")
    page.click("header")

    # Rich text keeps its formatting.
    open_toolbar(page, "#demo-rich")
    pick_model(page)
    page.wait_for_timeout(1500)
    shot(page, "rich-text", page.locator("#demo-rich"), popup)
    page.keyboard.press("Escape")
    page.click("header")

    # Lists and paragraphs keep their structure — show the applied result, which
    # is the whole point of this card, rather than the same review UI again.
    open_toolbar(page, "#demo-structure")
    pick_model(page)
    apply_all = popup.locator(".gramma2-apply-all-remaining")
    expect(apply_all).to_be_visible(timeout=20000)
    page.wait_for_timeout(2500)
    apply_all.click()
    page.wait_for_timeout(2000)
    page.click("header")
    page.wait_for_timeout(300)
    shot(page, "bulk-apply", page.locator("#demo-structure").locator("xpath=ancestor::section[1]"))
    page.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--record", action="store_true",
                        help="fetch missing corrections from a live Ollama and save them")
    parser.add_argument("--port", type=int, default=8555,
                        help="port for the mock server; the default is what the popup "
                             "screenshot should show, so stop the real server first")
    args = parser.parse_args()

    corrections = Corrections(args.record)
    port = args.port
    try:
        server = ThreadingHTTPServer(("127.0.0.1", port), make_handler(corrections))
    except OSError as e:
        print(f"cannot bind port {port}: {e}")
        print("stop the real server first:  supervisorctl stop gramma2")
        return 1
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{port}"
    print(f"mock server on {base}")

    user_data_dir = tempfile.mkdtemp(prefix="gramma2-shots-")
    with sync_playwright() as pw:
        context = pw.chromium.launch_persistent_context(
            user_data_dir,
            headless=False,
            args=[
                f"--disable-extensions-except={EXTENSION}",
                f"--load-extension={EXTENSION}",
                "--no-first-run",
                "--no-default-browser-check",
            ],
        )
        try:
            context.wait_for_event("serviceworker", timeout=10000)
        except Exception:
            pass
        ext_id = extension_id(context)
        # The popup screenshot shows this string, so use the documented form;
        # the mock is reachable at both spellings.
        seed_storage(context, ext_id, f"http://localhost:{port}")
        capture_popup(context, ext_id)
        capture_scenarios(context, f"{base}/demo/index.html")
        context.close()
    shutil.rmtree(user_data_dir, ignore_errors=True)
    server.shutdown()
    corrections.save()
    write_lock()

    if corrections.missing:
        print("\nMissing corrections (re-run with --record):")
        for text in dict.fromkeys(corrections.missing):
            print(f"  {text[:80]}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

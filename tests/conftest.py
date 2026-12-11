import json
import os
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from playwright.sync_api import sync_playwright


def _debug_teardown(message):
    if os.environ.get("GRAMMA2_DEBUG_TEARDOWN"):
        print(message, flush=True)


def force_close_persistent_context(context, playwright, user_data_dir, *, grace_seconds=2.0):
    """Best-effort shutdown for persistent Chromium contexts with extensions."""
    browser_flag = f"--user-data-dir={user_data_dir}"
    _debug_teardown(f"browser_context teardown: collect pids for {browser_flag}")
    target_pids = _collect_target_pids(playwright, browser_flag)
    deadline = time.monotonic() + grace_seconds
    while time.monotonic() < deadline:
        target_pids |= _collect_target_pids(playwright, browser_flag)
        if target_pids:
            break
        time.sleep(0.1)

    remaining = _live_pids(target_pids)
    if remaining:
        _debug_teardown(f"browser_context teardown: SIGTERM {sorted(remaining)}")
        _signal_pids(remaining, signal.SIGTERM)
        _wait_for_exit(remaining, timeout=1.0)

    remaining = _live_pids(target_pids)
    if remaining:
        _debug_teardown(f"browser_context teardown: SIGKILL {sorted(remaining)}")
        _signal_pids(remaining, signal.SIGKILL)
        _wait_for_exit(remaining, timeout=1.0)

    _debug_teardown("browser_context teardown: removing user data dir")
    shutil.rmtree(user_data_dir, ignore_errors=True)
    _debug_teardown("browser_context teardown: done")


def _collect_target_pids(playwright, browser_flag):
    targets = set()
    process_table = _process_table()
    driver_pid = _playwright_driver_pid(playwright)

    if driver_pid:
        targets.add(driver_pid)
        targets.update(_descendant_pids(driver_pid, process_table))

    for pid in _pids_with_arg(browser_flag, process_table):
        targets.add(pid)
        targets.update(_descendant_pids(pid, process_table))

    return targets


def _playwright_driver_pid(playwright):
    try:
        return playwright._impl_obj._connection._transport._proc.pid
    except Exception:
        return None


def _process_table():
    try:
        output = subprocess.check_output(
            ["ps", "-eo", "pid=,ppid=,args="],
            text=True,
        )
    except Exception:
        return []

    rows = []
    for line in output.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 3:
            continue
        try:
            pid = int(parts[0])
            ppid = int(parts[1])
        except ValueError:
            continue
        rows.append((pid, ppid, parts[2]))
    return rows


def _descendant_pids(root_pid, process_table):
    children_by_parent = {}
    for pid, ppid, _args in process_table:
        children_by_parent.setdefault(ppid, []).append(pid)

    descendants = set()
    queue = [root_pid]
    while queue:
        parent_pid = queue.pop()
        for child_pid in children_by_parent.get(parent_pid, ()):
            if child_pid in descendants:
                continue
            descendants.add(child_pid)
            queue.append(child_pid)
    return descendants


def _pids_with_arg(arg_fragment, process_table):
    return {
        pid
        for pid, _ppid, args in process_table
        if arg_fragment in args
    }


def _live_pids(pids):
    live = set()
    for pid in pids:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            continue
        except PermissionError:
            live.add(pid)
        else:
            live.add(pid)
    return live


def _signal_pids(pids, sig):
    for pid in sorted(pids, reverse=True):
        try:
            os.kill(pid, sig)
        except ProcessLookupError:
            continue


def _wait_for_exit(pids, *, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not _live_pids(pids):
            return True
        time.sleep(0.1)
    return not _live_pids(pids)


# ---------------------------------------------------------------------------
# Mock grammar server on port 8555 (deterministic, no real LLM)
# ---------------------------------------------------------------------------

# The key the mock server demands, and the e2e suite seeds into the extension.
TEST_API_KEY = "e2e-test-key-0123456789"

_DEFAULT_MOCK_MODELS = [
    {"name": "granite4:tiny-h", "label": "granite4"},
    {"name": "qwen3.5:9b", "label": "qwen3.5"},
]


# Sentences whose corrections contain real deletions as well as insertions, so
# the inline diff view can be tested on more than the generic "Fixed: " prefix.
DIFF_CASES = {
    "Their going to the meeting tommorow afternoon with the whole team.":
        "They are going to the meeting tomorrow afternoon with the whole team.",
    "Me and him was reviewing the document since three hours already.":
        "He and I have been reviewing the document for three hours already.",
    "The weathers is very good today so we doesnt need a umbrella.":
        "The weather is very good today, so we do not need an umbrella.",
    "She have been working on this project since three years now.":
        "She has been working on this project for three years now.",
}


class _MockGrammarHandler(SimpleHTTPRequestHandler):
    # Sentences that the mock will return unchanged (for testing 0-change and partial-change)
    UNCHANGED_PREFIXES = ("This sentence is perfect",)

    # Class-level delay for /improve requests (ms). Set by fixtures for timing tests.
    _improve_delay_ms = 0

    # Track received debug-log requests (class-level list, shared across handler instances)
    debug_log_records = []

    # Models reported by GET /models. Set to None to simulate Ollama being down.
    models = _DEFAULT_MOCK_MODELS.copy()
    codex_available = True

    # Track the bodies of received /improve requests, so tests can assert which
    # model the extension asked for.
    improve_requests = []

    # API key the mock last saw on any request, so tests can assert it was sent.
    last_api_key = None

    # (status, body, content type) GET /models answers with instead of the
    # normal flow — for failures the real server produces before any route runs,
    # such as the Host check's plain-text 400.
    forced_models_response = None

    # No do_OPTIONS and no CORS headers, like the real server: the extension
    # calls from its service worker and popup, which host_permissions exempt
    # from CORS. A preflight reaching this handler would fail the test.

    def _authorized(self):
        """Mirror the real server: answer 401 unless X-Gramma2-Key matches."""
        self.__class__.last_api_key = self.headers.get("X-Gramma2-Key")
        if self.__class__.last_api_key == TEST_API_KEY:
            return True
        self.send_response(401)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"error": "invalid or missing API key"}).encode())
        return False

    def do_GET(self):
        if self.path != "/models":
            return super().do_GET()
        forced = self.__class__.forced_models_response
        if forced is not None:
            status, body, content_type = forced
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.end_headers()
            self.wfile.write(body.encode())
            return
        if not self._authorized():
            return
        if self.__class__.models is None:
            status, body = 503, {
                "error": "cannot reach Ollama",
                "codex_available": self.__class__.codex_available,
            }
        else:
            status, body = 200, {
                "models": self.__class__.models,
                "codex_available": self.__class__.codex_available,
            }
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def _improve_suggestion(self, text):
        """Generate a suggestion for the given text. Unchanged prefixes return text as-is."""
        if any(text.startswith(p) for p in self.UNCHANGED_PREFIXES):
            return text
        # Blocks arrive with their surrounding whitespace, so match on the
        # stripped text and hand the same whitespace back.
        stripped = text.strip()
        if stripped in DIFF_CASES:
            lead = text[:len(text) - len(text.lstrip())]
            trail = text[len(text.rstrip()):]
            return lead + DIFF_CASES[stripped] + trail
        if text == "Start repeat bridge repeat old finish.":
            return "Rewrite repeat bridge repeat new finish."
        return f"Fixed: {text}"

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(length) if length else b"{}"
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            data = {}

        if not self._authorized():
            return

        if self.path == "/debug-log":
            self.__class__.debug_log_records.append(data)
            body = json.dumps({"ok": True})
        elif self.path == "/improve":
            self.__class__.improve_requests.append(data)
            if self._improve_delay_ms > 0:
                time.sleep(self._improve_delay_ms / 1000)
            text = data.get("text", "")
            suggestion = self._improve_suggestion(text)
            body = json.dumps({"suggestions": [suggestion]})
        elif self.path == "/improve-batch":
            sentences = data.get("sentences", [])
            results = []
            for s in sentences:
                results.append({
                    "original": s,
                    "suggestion": self._improve_suggestion(s),
                })
            body = json.dumps({"results": results})
        else:
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": "not found"}).encode())
            return

        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, format, *args):
        pass  # silence request logs during tests


class _ReusableHTTPServer(ThreadingHTTPServer):
    # Threaded, not the single-threaded HTTPServer: the popup fires GET /models
    # on open, and a page closed mid-fetch leaves that handler stuck, which on a
    # single-threaded server blocks every later /improve request too.
    allow_reuse_address = True
    daemon_threads = True


@pytest.fixture(scope="session")
def mock_server():
    server = _ReusableHTTPServer(("127.0.0.1", 8555), _MockGrammarHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield server
    _debug_teardown("mock_server teardown: shutdown start")
    server.shutdown()
    server.server_close()
    _debug_teardown("mock_server teardown: shutdown done")


# ---------------------------------------------------------------------------
# Static file server for test_page.html
# ---------------------------------------------------------------------------

@pytest.fixture(scope="session")
def test_page_server():
    tests_dir = str(Path(__file__).parent)

    class _Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=tests_dir, **kwargs)

        def log_message(self, format, *args):
            pass

    # Pick a random available port
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()

    # Threaded for the same reason as the mock API server: a page closed while
    # a request is in flight must not stall every later one.
    server = ThreadingHTTPServer(("127.0.0.1", port), _Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{port}/test_page.html"
    _debug_teardown("test_page_server teardown: shutdown start")
    server.shutdown()
    server.server_close()
    _debug_teardown("test_page_server teardown: shutdown done")


# ---------------------------------------------------------------------------
# Playwright browser context with the extension loaded
# ---------------------------------------------------------------------------

@pytest.fixture(scope="session")
def browser_context(mock_server):
    ext_path = str(Path(__file__).parent.parent / "extension")
    user_data_dir = tempfile.mkdtemp(prefix="gramma2-test-")

    pw = sync_playwright().start()
    context = pw.chromium.launch_persistent_context(
        user_data_dir,
        headless=False,
        handle_sigint=False,
        handle_sigterm=False,
        handle_sighup=False,
        args=[
            f"--disable-extensions-except={ext_path}",
            f"--load-extension={ext_path}",
            "--no-first-run",
            "--no-default-browser-check",
        ],
    )
    yield context
    _debug_teardown("browser_context teardown: start")
    force_close_persistent_context(context, pw, user_data_dir)


# ---------------------------------------------------------------------------
# Fresh page per test
# ---------------------------------------------------------------------------

@pytest.fixture
def page(test_page_server, browser_context):
    from playwright.sync_api import expect

    page = browser_context.new_page()
    page.set_default_timeout(5000)  # fail fast — 5s instead of 30s
    page.goto(test_page_server)
    expect(page.locator(".gramma2-icon")).to_be_hidden(timeout=5000)
    yield page
    page.close()


@pytest.fixture
def slow_improve():
    """Make /improve responses slow for testing progressive waiting states."""
    _MockGrammarHandler._improve_delay_ms = 500
    yield
    _MockGrammarHandler._improve_delay_ms = 0


@pytest.fixture
def debug_log_records():
    """Provide access to debug-log records received by the mock server, cleared before each test."""
    _MockGrammarHandler.debug_log_records.clear()
    yield _MockGrammarHandler.debug_log_records


@pytest.fixture
def improve_requests():
    """Bodies of /improve requests received by the mock server, cleared before each test."""
    _MockGrammarHandler.improve_requests.clear()
    yield _MockGrammarHandler.improve_requests


class _MockModelsControl:
    """Handle for tests to change what GET /models reports, mid-test if needed.

    Tests must not import _MockGrammarHandler themselves: pytest loads this file
    as `conftest`, so `from tests.conftest import ...` yields a *second* module
    object whose class is not the one the running server uses.
    """

    def set(self, models):
        """Pass a list of {name, label}, or None to simulate Ollama being down."""
        _MockGrammarHandler.models = models

    def set_codex_available(self, available):
        _MockGrammarHandler.codex_available = available

    def force_response(self, status, body, content_type="application/json"):
        """Make GET /models answer exactly this, bypassing the key check."""
        _MockGrammarHandler.forced_models_response = (status, body, content_type)


# The local backend no longer has a fixed "Local" tab — it needs a model ticked
# in the popup. Most tests exercise the local backend, so seed this one.
SEEDED_LOCAL_MODEL = "granite4:tiny-h"
SEEDED_LOCAL_LABEL = "granite4"


def set_model_storage(browser_context, extension_id, values):
    """Write model-related keys into the extension's chrome.storage.local."""
    page = browser_context.new_page()
    page.goto(f"chrome-extension://{extension_id}/popup.html")
    page.wait_for_load_state("domcontentloaded")
    page.evaluate("v => chrome.storage.local.set(v)", values)
    page.wait_for_timeout(150)
    page.close()


@pytest.fixture
def clean_model_storage(browser_context, extension_id):
    """Start from no selected models, then restore the seed for later tests."""
    set_model_storage(browser_context, extension_id, {
        "enabledModels": [],
        "cachedModels": [],
        "cachedCodexAvailable": True,
        "modelsFetchedAt": 0,
    })
    yield
    set_model_storage(browser_context, extension_id, {
        "enabledModels": [SEEDED_LOCAL_MODEL],
        "cachedModels": _DEFAULT_MOCK_MODELS,
    })


@pytest.fixture
def mock_models():
    control = _MockModelsControl()
    yield control
    _MockGrammarHandler.models = _DEFAULT_MOCK_MODELS.copy()
    _MockGrammarHandler.codex_available = True
    _MockGrammarHandler.forced_models_response = None


@pytest.fixture
def models_unavailable(mock_models):
    """Make GET /models fail, as if Ollama were down."""
    mock_models.set(None)
    yield mock_models


@pytest.fixture
def no_codex(mock_models):
    """Report Codex as unavailable from GET /models."""
    mock_models.set_codex_available(False)
    yield mock_models


@pytest.fixture(scope="session")
def extension_id(browser_context):
    """Discover the installed extension's ID from its service worker URL.

    Wait rather than reading the list once: the worker is not always registered
    by the time the first test runs. Locally it usually is, so a single read
    passed for a long time; on a cold CI runner it lags behind context startup
    and every test failed here.

    wait_for_event alone will not do either — it never fires if the worker
    registered before the wait began — so re-check the list on each pass.
    """
    deadline = time.monotonic() + 30
    while True:
        for sw in browser_context.service_workers:
            url = sw.url
            # chrome-extension://<id>/background.js
            if url.startswith("chrome-extension://") and "background.js" in url:
                return url.split("/")[2]
        if time.monotonic() >= deadline:
            break
        try:
            browser_context.wait_for_event("serviceworker", timeout=2000)
        except Exception:
            pass
    raise RuntimeError("Could not discover Gramma2 extension ID from service workers")

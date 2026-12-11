import io
import json
import subprocess
import time
import urllib.error
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from server.app import app
from server.backends import (
    OllamaUnavailable,
    list_ollama_models,
    model_label,
    short_model_label,
)
from server.prompt import PROMPT_TEMPLATE
from server.service import clear_cache


@pytest.fixture(autouse=True)
def _fresh_cache():
    clear_cache()
    yield
    clear_cache()


TEST_API_KEY = "test-key-0123456789abcdef"


@pytest.fixture(autouse=True)
def _api_key(monkeypatch):
    monkeypatch.setenv("GRAMMA2_API_KEY", TEST_API_KEY)


@pytest.fixture
def client():
    # base_url sets the Host header; "testserver" would fail the Host check.
    return TestClient(
        app, base_url="http://localhost", headers={"X-Gramma2-Key": TEST_API_KEY}
    )


@pytest.fixture
def anon_client():
    """A client that sends no API key, as a web page would."""
    return TestClient(app, base_url="http://localhost")


# ---------------------------------------------------------------------------
# POST /improve
# ---------------------------------------------------------------------------

def test_fake_backend(client):
    resp = client.post("/improve", json={"text": "he go to store", "backend": "fake"})
    assert resp.status_code == 200
    assert resp.json()["suggestions"] == ["Fixed: he go to store"]


@patch("server.backends.call_local")
def test_local_backend(mock_call, client):
    mock_call.return_value = "He went to the store."
    resp = client.post("/improve", json={"text": "he go to store", "backend": "local"})
    assert resp.status_code == 200
    assert resp.json()["suggestions"] == ["He went to the store."]


@patch("server.backends.call_codex")
def test_codex_backend(mock_call, client):
    mock_call.return_value = "He went to the store."
    resp = client.post("/improve", json={"text": "he go to store", "backend": "codex"})
    assert resp.status_code == 200
    assert resp.json()["suggestions"] == ["He went to the store."]


@patch("server.backends.call_local")
def test_default_backend_is_local(mock_call, client):
    mock_call.return_value = "Fixed text"
    client.post("/improve", json={"text": "test"})
    mock_call.assert_called_once()


def test_unknown_backend(client):
    resp = client.post("/improve", json={"text": "test", "backend": "unknown"})
    assert resp.status_code == 400
    assert "unknown backend" in resp.json()["error"]


def test_improve_empty_text(client):
    resp = client.post("/improve", json={"text": ""})
    assert resp.status_code == 400
    assert "error" in resp.json()


def test_improve_missing_text(client):
    resp = client.post("/improve", json={})
    assert resp.status_code == 400
    assert "error" in resp.json()


@patch("server.backends.call_local")
def test_backend_failure(mock_call, client):
    mock_call.side_effect = RuntimeError("Connection refused")
    resp = client.post("/improve", json={"text": "he go to store", "backend": "local"})
    assert resp.status_code == 500
    assert "error" in resp.json()


def test_prompt_template_formats_with_literal_braces():
    rendered = PROMPT_TEMPLATE.format(text="hello")
    assert "delimiters such as `()`, `[]`, `{}`, angle brackets" in rendered
    assert "Input: {abc}" in rendered
    assert "Output: {abc}" in rendered
    assert "rewrite the full sentence so it sounds natural" in rendered
    assert 'Output ONLY valid JSON: {"suggestion": "corrected text"}' in rendered
    assert "Return ONLY the corrected text" not in rendered
    assert rendered.endswith("Text:\nhello")


def test_no_cors_headers_for_web_pages(client):
    """A web page must not be able to read responses from the local server."""
    resp = client.post(
        "/improve",
        json={"text": "test", "backend": "fake"},
        headers={"Origin": "https://evil.example"},
    )
    assert "access-control-allow-origin" not in resp.headers


def test_preflight_from_web_page_is_not_granted(anon_client):
    resp = anon_client.options(
        "/improve",
        headers={
            "Origin": "https://evil.example",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type,x-gramma2-key",
        },
    )
    assert "access-control-allow-origin" not in resp.headers


# ---------------------------------------------------------------------------
# Authentication, Host check, size limits
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("method,path,body", [
    ("get", "/models", None),
    ("post", "/improve", {"text": "he go to store", "backend": "fake"}),
    ("post", "/improve-batch", {"sentences": ["he go."], "backend": "fake"}),
    ("post", "/debug-log", {"session_id": "abc", "event": "e"}),
])
def test_every_endpoint_requires_the_api_key(anon_client, method, path, body):
    kwargs = {"json": body} if body is not None else {}
    resp = getattr(anon_client, method)(path, **kwargs)
    assert resp.status_code == 401
    assert resp.json() == {"error": "invalid or missing API key"}


@patch("server.backends.call_codex")
def test_wrong_api_key_never_reaches_a_backend(mock_call, anon_client):
    resp = anon_client.post(
        "/improve",
        json={"text": "he go to store", "backend": "codex"},
        headers={"X-Gramma2-Key": "wrong-key-0123456789abcdef"},
    )
    assert resp.status_code == 401
    mock_call.assert_not_called()


def test_api_key_is_checked_before_the_body(anon_client):
    """An unauthenticated caller learns nothing about what a valid body looks like."""
    resp = anon_client.post("/improve", json={"text": 123})
    assert resp.status_code == 401


@pytest.mark.parametrize("configured", ["", "too-short"])
def test_server_without_a_usable_key_refuses_everything(client, monkeypatch, configured):
    monkeypatch.setenv("GRAMMA2_API_KEY", configured)
    resp = client.post("/improve", json={"text": "he go to store", "backend": "fake"})
    assert resp.status_code == 503
    assert resp.json() == {"error": "server has no API key configured"}


def test_empty_key_header_does_not_match_an_empty_config(anon_client, monkeypatch):
    monkeypatch.setenv("GRAMMA2_API_KEY", "")
    resp = anon_client.get("/models", headers={"X-Gramma2-Key": ""})
    assert resp.status_code == 503


def test_foreign_host_header_is_rejected():
    """DNS rebinding: the attacker's page still sends its own hostname."""
    client = TestClient(
        app, base_url="http://attacker.example", headers={"X-Gramma2-Key": TEST_API_KEY}
    )
    resp = client.post("/improve", json={"text": "he go to store", "backend": "fake"})
    assert resp.status_code == 400


def test_127_0_0_1_host_is_accepted():
    client = TestClient(
        app, base_url="http://127.0.0.1:8555", headers={"X-Gramma2-Key": TEST_API_KEY}
    )
    resp = client.post("/improve", json={"text": "he go to store", "backend": "fake"})
    assert resp.status_code == 200


def test_interactive_docs_are_disabled(client):
    for path in ("/docs", "/redoc", "/openapi.json"):
        assert client.get(path).status_code == 404


def test_text_over_the_limit_is_rejected(client):
    from server.security import MAX_TEXT_LENGTH

    resp = client.post(
        "/improve", json={"text": "a" * (MAX_TEXT_LENGTH + 1), "backend": "fake"}
    )
    assert resp.status_code == 400


def test_batch_over_the_limit_is_rejected(client):
    from server.security import MAX_BATCH_SENTENCES

    resp = client.post(
        "/improve-batch",
        json={"sentences": ["ok."] * (MAX_BATCH_SENTENCES + 1), "backend": "fake"},
    )
    assert resp.status_code == 400


def test_oversized_body_is_rejected_before_parsing(client):
    from server.security import MAX_BODY_BYTES

    resp = client.post(
        "/debug-log",
        content=b"x" * (MAX_BODY_BYTES + 1),
        headers={"Content-Type": "application/json"},
    )
    assert resp.status_code == 413


def test_wrong_path(client):
    resp = client.post("/nonexistent", json={"text": "hello"})
    assert resp.status_code in (404, 405)


# ---------------------------------------------------------------------------
# POST /improve-batch
# ---------------------------------------------------------------------------

def test_improve_batch_fake(client):
    resp = client.post(
        "/improve-batch",
        json={"sentences": ["He go to store.", "She dont like it."], "backend": "fake"},
    )
    assert resp.status_code == 200
    results = resp.json()["results"]
    assert len(results) == 2
    assert results[0]["original"] == "He go to store."
    assert results[0]["suggestion"] == "Fixed: He go to store."
    assert results[1]["original"] == "She dont like it."


@patch("server.backends.call_local")
def test_improve_batch_local(mock_call, client):
    mock_call.side_effect = lambda text, **kwargs: f"Corrected: {text}"
    resp = client.post(
        "/improve-batch",
        json={"sentences": ["Bad grammar."], "backend": "local"},
    )
    assert resp.status_code == 200
    assert resp.json()["results"][0]["suggestion"] == "Corrected: Bad grammar."


@patch("server.backends.call_codex")
def test_improve_batch_codex(mock_call, client):
    mock_call.side_effect = lambda text, **kwargs: f"Codex: {text}"
    resp = client.post(
        "/improve-batch",
        json={"sentences": ["Bad grammar."], "backend": "codex"},
    )
    assert resp.status_code == 200
    assert resp.json()["results"][0]["suggestion"] == "Codex: Bad grammar."


def test_improve_batch_empty_list(client):
    resp = client.post("/improve-batch", json={"sentences": [], "backend": "fake"})
    assert resp.status_code == 400
    assert "non-empty" in resp.json()["error"]


def test_improve_batch_invalid_sentence_item(client):
    resp = client.post(
        "/improve-batch", json={"sentences": ["ok", ""], "backend": "fake"}
    )
    assert resp.status_code == 400
    assert "non-empty string" in resp.json()["error"]


def test_improve_batch_unknown_backend(client):
    resp = client.post(
        "/improve-batch", json={"sentences": ["hello"], "backend": "nope"}
    )
    assert resp.status_code == 400
    assert "unknown backend" in resp.json()["error"]


def test_improve_batch_preserves_order(client):
    sentences = [f"Sentence {i}." for i in range(5)]
    resp = client.post(
        "/improve-batch", json={"sentences": sentences, "backend": "fake"}
    )
    assert resp.status_code == 200
    for i, r in enumerate(resp.json()["results"]):
        assert r["original"] == f"Sentence {i}."


@patch("server.service.improve_single")
def test_improve_batch_parallel(mock_single, client):
    def slow_improve(text, backend, **kwargs):
        time.sleep(0.3)
        return f"Fixed: {text}"

    mock_single.side_effect = slow_improve
    sentences = ["A.", "B.", "C."]
    start = time.monotonic()
    resp = client.post(
        "/improve-batch", json={"sentences": sentences, "backend": "fake"}
    )
    elapsed = time.monotonic() - start
    assert resp.status_code == 200
    assert len(resp.json()["results"]) == 3
    assert elapsed < 0.7


# ---------------------------------------------------------------------------
# Cache tests
# ---------------------------------------------------------------------------

def test_cache_hit_avoids_backend_call(client):
    with patch("server.backends.call_fake") as mock_call:
        mock_call.return_value = "Fixed: hello"
        # First call — cache miss
        client.post("/improve", json={"text": "hello", "backend": "fake"})
        assert mock_call.call_count == 1
        # Second call — cache hit
        client.post("/improve", json={"text": "hello", "backend": "fake"})
        assert mock_call.call_count == 1


def test_different_backends_have_separate_cache(client):
    with patch("server.backends.call_fake") as mock_fake, \
         patch("server.backends.call_local") as mock_local:
        mock_fake.return_value = "Fake result"
        mock_local.return_value = "Local result"

        client.post("/improve", json={"text": "hello", "backend": "fake"})
        client.post("/improve", json={"text": "hello", "backend": "local"})

        mock_fake.assert_called_once()
        mock_local.assert_called_once()


def test_backend_failure_does_not_cache(client):
    with patch("server.backends.call_fake") as mock_call:
        mock_call.side_effect = RuntimeError("fail")
        resp = client.post("/improve", json={"text": "hello", "backend": "fake"})
        assert resp.status_code == 500

        # Fix the backend and retry — should call again (not cached)
        mock_call.side_effect = None
        mock_call.return_value = "Fixed: hello"
        resp = client.post("/improve", json={"text": "hello", "backend": "fake"})
        assert resp.status_code == 200
        assert mock_call.call_count == 2


# ---------------------------------------------------------------------------
# POST /debug-log
# ---------------------------------------------------------------------------

def test_debug_log_rejected_when_disabled(client, monkeypatch):
    monkeypatch.delenv("GRAMMA2_DEBUG_LOG", raising=False)
    resp = client.post(
        "/debug-log",
        json={"session_id": "abc", "event": "selection_captured", "payload": {"x": 1}},
    )
    assert resp.status_code == 404
    assert "disabled" in resp.json()["error"]


def test_debug_log_writes_jsonl_when_enabled(client, monkeypatch, tmp_path):
    log_dir = tmp_path / "logs"
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG", "1")
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG_DIR", str(log_dir))

    resp = client.post(
        "/debug-log",
        json={
            "session_id": "session-1",
            "event": "apply_attempt",
            "payload": {"mode": "rich-selection", "text": "hello"},
            "timestamp": "2026-03-17T12:00:00+00:00",
        },
    )
    assert resp.status_code == 200
    assert resp.json()["ok"] is True

    log_file = log_dir / "session-1.jsonl"
    assert log_file.exists()
    lines = log_file.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 1
    record = json.loads(lines[0])
    assert record["session_id"] == "session-1"
    assert record["event"] == "apply_attempt"
    assert record["payload"]["mode"] == "rich-selection"
    assert record["timestamp"] == "2026-03-17T12:00:00+00:00"


def test_debug_log_appends_multiple_lines_for_same_session(client, monkeypatch, tmp_path):
    log_dir = tmp_path / "logs"
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG", "1")
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG_DIR", str(log_dir))

    for event in ("selection_captured", "backend_request"):
        resp = client.post(
            "/debug-log",
            json={"session_id": "session-2", "event": event, "payload": {"ok": True}},
        )
        assert resp.status_code == 200

    log_file = log_dir / "session-2.jsonl"
    lines = log_file.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 2
    records = [json.loads(line) for line in lines]
    assert records[0]["event"] == "selection_captured"
    assert records[1]["event"] == "backend_request"


def test_improve_writes_correlated_debug_request_and_response(client, monkeypatch, tmp_path):
    log_dir = tmp_path / "logs"
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG", "1")
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG_DIR", str(log_dir))

    resp = client.post(
        "/improve",
        json={
            "text": "he go to store",
            "backend": "fake",
            "debug_session_id": "session-3",
            "debug_request_id": "req-1",
        },
    )
    assert resp.status_code == 200
    assert resp.json()["suggestions"] == ["Fixed: he go to store"]

    log_file = log_dir / "session-3.jsonl"
    lines = log_file.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 2
    records = [json.loads(line) for line in lines]
    assert records[0]["event"] == "improve_request"
    assert records[0]["payload"]["request_id"] == "req-1"
    assert records[0]["payload"]["text"] == "he go to store"
    assert records[1]["event"] == "improve_response"
    assert records[1]["payload"]["request_id"] == "req-1"
    assert records[1]["payload"]["suggestions"] == ["Fixed: he go to store"]


def test_improve_batch_writes_correlated_debug_request_and_response(client, monkeypatch, tmp_path):
    log_dir = tmp_path / "logs"
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG", "1")
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG_DIR", str(log_dir))

    resp = client.post(
        "/improve-batch",
        json={
            "sentences": ["first", "second"],
            "backend": "fake",
            "debug_session_id": "session-4",
            "debug_request_id": "req-2",
        },
    )
    assert resp.status_code == 200

    log_file = log_dir / "session-4.jsonl"
    lines = log_file.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 2
    records = [json.loads(line) for line in lines]
    assert records[0]["event"] == "improve_batch_request"
    assert records[0]["payload"]["request_id"] == "req-2"
    assert records[0]["payload"]["sentences"] == ["first", "second"]
    assert records[1]["event"] == "improve_batch_response"
    assert records[1]["payload"]["request_id"] == "req-2"
    assert records[1]["payload"]["results"][0]["suggestion"] == "Fixed: first"


def test_improve_local_logs_raw_model_response(client, monkeypatch, tmp_path):
    log_dir = tmp_path / "logs"
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG", "1")
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG_DIR", str(log_dir))

    raw_output = '{"suggestion": "He went to the store."}'

    class _FakeOllamaResponse:
        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        def read(self):
            return json.dumps({"response": raw_output}).encode()

    with patch("server.backends.urllib.request.urlopen", return_value=_FakeOllamaResponse()):
        resp = client.post(
            "/improve",
            json={
                "text": "he go to store",
                "backend": "local",
                "debug_session_id": "session-5",
                "debug_request_id": "req-3",
            },
        )

    assert resp.status_code == 200
    assert resp.json()["suggestions"] == ["He went to the store."]

    log_file = log_dir / "session-5.jsonl"
    lines = log_file.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 3
    records = [json.loads(line) for line in lines]
    assert records[0]["event"] == "improve_request"
    assert records[1]["event"] == "model_raw_response"
    assert records[1]["payload"]["request_id"] == "req-3"
    assert records[1]["payload"]["backend"] == "local"
    assert records[1]["payload"]["text"] == "he go to store"
    assert records[1]["payload"]["raw_output"] == raw_output
    assert records[2]["event"] == "improve_response"


# ---------------------------------------------------------------------------
# Model listing — GET /models
# ---------------------------------------------------------------------------

def _tags_response(*names):
    """Fake body of Ollama's /api/tags."""
    return io.BytesIO(json.dumps({"models": [{"name": n} for n in names]}).encode())


def test_model_label_strips_registry_path_and_tag():
    assert model_label("granite4:tiny-h") == "granite4"
    assert model_label("qwen3.5:9b") == "qwen3.5"
    assert model_label("SpeakLeash/bielik-11b-v3.0-instruct:Q6_K") == "bielik-11b-v3.0-instruct"
    assert (
        model_label("hf.co/mitkox/FastContext-1.0-4B-RL-Q4_K_M-GGUF:latest")
        == "FastContext-1.0-4B-RL-Q4_K_M-GGUF"
    )


def test_short_model_label_also_cuts_at_the_first_dash():
    assert short_model_label("SpeakLeash/bielik-11b-v3.0-instruct:Q6_K") == "bielik"
    assert short_model_label("granite3.1-dense:2b") == "granite3.1"
    assert (
        short_model_label("hf.co/mitkox/FastContext-1.0-4B-RL-Q4_K_M-GGUF:latest")
        == "FastContext"
    )
    # Nothing to cut.
    assert short_model_label("granite4:tiny-h") == "granite4"


def test_model_label_handles_name_without_tag():
    assert model_label("gemma") == "gemma"


@patch("server.backends.urllib.request.urlopen")
def test_list_ollama_models_returns_sorted_names_with_labels(mock_urlopen):
    mock_urlopen.return_value.__enter__.return_value = _tags_response(
        "qwen3.5:9b", "granite4:tiny-h"
    )
    models = list_ollama_models()
    assert models == [
        {"name": "granite4:tiny-h", "label": "granite4"},
        {"name": "qwen3.5:9b", "label": "qwen3.5"},
    ]


@patch("server.backends.urllib.request.urlopen")
def test_models_are_sorted_by_label_ignoring_case_and_registry_prefix(mock_urlopen):
    """Sorting on the raw name would put 'SpeakLeash/...' first and bury 'hf.co/...'."""
    mock_urlopen.return_value.__enter__.return_value = _tags_response(
        "qwen3:14b",
        "SpeakLeash/bielik-11b-v3.0-instruct:Q6_K",
        "hf.co/mitkox/FastContext-1.0-4B-RL-Q4_K_M-GGUF:latest",
        "granite4:tiny-h",
    )
    assert [m["label"] for m in list_ollama_models()] == [
        "bielik",
        "FastContext",
        "granite4",
        "qwen3",
    ]


@patch("server.backends.urllib.request.urlopen")
def test_colliding_labels_fall_back_to_full_names(mock_urlopen):
    """gemma:7b and gemma:latest collide at every level, so both keep full names."""
    mock_urlopen.return_value.__enter__.return_value = _tags_response(
        "gemma:7b", "gemma:latest", "granite4:tiny-h"
    )
    labels = {m["name"]: m["label"] for m in list_ollama_models()}
    assert labels["gemma:7b"] == "gemma:7b"
    assert labels["gemma:latest"] == "gemma:latest"
    assert labels["granite4:tiny-h"] == "granite4"


@patch("server.backends.urllib.request.urlopen")
def test_labels_grow_only_one_level_when_that_is_enough(mock_urlopen):
    """Both shorten to 'qwen3.5', but the tag-stripped form already separates them."""
    mock_urlopen.return_value.__enter__.return_value = _tags_response(
        "qwen3.5-cc:latest", "qwen3.5:9b"
    )
    labels = {m["name"]: m["label"] for m in list_ollama_models()}
    assert labels["qwen3.5-cc:latest"] == "qwen3.5-cc"
    assert labels["qwen3.5:9b"] == "qwen3.5"


@patch("server.backends.urllib.request.urlopen")
def test_labels_use_the_short_form_when_unambiguous(mock_urlopen):
    mock_urlopen.return_value.__enter__.return_value = _tags_response(
        "SpeakLeash/bielik-11b-v3.0-instruct:Q6_K",
        "granite3.1-dense:2b",
        "hf.co/mitkox/FastContext-1.0-4B-RL-Q4_K_M-GGUF:latest",
    )
    labels = {m["name"]: m["label"] for m in list_ollama_models()}
    assert labels["SpeakLeash/bielik-11b-v3.0-instruct:Q6_K"] == "bielik"
    assert labels["granite3.1-dense:2b"] == "granite3.1"
    assert labels["hf.co/mitkox/FastContext-1.0-4B-RL-Q4_K_M-GGUF:latest"] == "FastContext"


@patch("server.backends.urllib.request.urlopen", side_effect=OSError("refused"))
def test_list_ollama_models_raises_when_ollama_is_down(mock_urlopen):
    with pytest.raises(OllamaUnavailable):
        list_ollama_models()


@patch("server.app.codex_available", return_value=True)
@patch("server.app.list_ollama_models")
def test_models_endpoint_returns_models_and_codex_flag(mock_list, mock_codex, client):
    mock_list.return_value = [{"name": "granite4:tiny-h", "label": "granite4"}]
    resp = client.get("/models")
    assert resp.status_code == 200
    assert resp.json() == {
        "models": [{"name": "granite4:tiny-h", "label": "granite4"}],
        "codex_available": True,
    }


@patch("server.app.codex_available", return_value=False)
@patch("server.app.list_ollama_models", side_effect=OllamaUnavailable("cannot reach Ollama"))
def test_models_endpoint_returns_503_when_ollama_is_down(mock_list, mock_codex, client):
    resp = client.get("/models")
    assert resp.status_code == 503
    body = resp.json()
    assert "cannot reach Ollama" in body["error"]
    # The extension still needs to know whether it can offer the Codex tab.
    assert body["codex_available"] is False


# ---------------------------------------------------------------------------
# Per-model requests
# ---------------------------------------------------------------------------

@patch("server.backends.call_local")
def test_improve_forwards_explicit_model(mock_call, client):
    mock_call.return_value = "Fixed."
    resp = client.post(
        "/improve",
        json={"text": "he go to store", "backend": "local", "model": "qwen3.5:9b"},
    )
    assert resp.status_code == 200
    assert mock_call.call_args.kwargs["model"] == "qwen3.5:9b"


@patch("server.backends.call_local")
def test_improve_without_model_leaves_server_default(mock_call, client):
    mock_call.return_value = "Fixed."
    client.post("/improve", json={"text": "he go to store", "backend": "local"})
    assert "model" not in mock_call.call_args.kwargs


@patch("server.backends.call_codex")
def test_model_is_ignored_for_codex(mock_call, client):
    """Codex has its own model; an Ollama model name must not leak into it."""
    mock_call.return_value = "Fixed."
    resp = client.post(
        "/improve",
        json={"text": "he go to store", "backend": "codex", "model": "qwen3.5:9b"},
    )
    assert resp.status_code == 200
    assert "model" not in mock_call.call_args.kwargs


@patch("server.backends.call_local")
def test_different_models_have_separate_cache(mock_call, client):
    mock_call.side_effect = ["From granite.", "From qwen."]
    body = {"text": "he go to store", "backend": "local"}

    first = client.post("/improve", json={**body, "model": "granite4:tiny-h"})
    second = client.post("/improve", json={**body, "model": "qwen3.5:9b"})

    assert first.json()["suggestions"] == ["From granite."]
    assert second.json()["suggestions"] == ["From qwen."]
    assert mock_call.call_count == 2


@patch("server.backends.call_local")
def test_same_model_hits_cache(mock_call, client):
    mock_call.return_value = "Fixed."
    body = {"text": "he go to store", "backend": "local", "model": "granite4:tiny-h"}

    client.post("/improve", json=body)
    client.post("/improve", json=body)

    assert mock_call.call_count == 1


@patch("server.backends.call_local")
def test_improve_batch_forwards_model(mock_call, client):
    mock_call.return_value = "Fixed."
    resp = client.post(
        "/improve-batch",
        json={"sentences": ["he go", "she go"], "backend": "local", "model": "qwen3.5:9b"},
    )
    assert resp.status_code == 200
    assert all(c.kwargs["model"] == "qwen3.5:9b" for c in mock_call.call_args_list)


def test_overlong_model_name_is_rejected(client):
    resp = client.post(
        "/improve",
        json={"text": "he go to store", "backend": "local", "model": "x" * 500},
    )
    assert resp.status_code == 400


@patch("server.backends.urllib.request.urlopen")
def test_missing_ollama_model_reports_the_model_name(mock_urlopen, client):
    """A model that is not pulled must not surface as a bare KeyError."""
    mock_urlopen.side_effect = urllib.error.HTTPError(
        "http://localhost:11434/api/generate",
        404,
        "Not Found",
        {},
        io.BytesIO(b'{"error":"model \'nope:1b\' not found"}'),
    )
    resp = client.post(
        "/improve",
        json={"text": "he go to store", "backend": "local", "model": "nope:1b"},
    )
    assert resp.status_code == 500
    assert "nope:1b" in resp.json()["error"]


@patch("server.backends.urllib.request.urlopen")
def test_local_request_disables_thinking(mock_urlopen, client):
    """Reasoning models leave 'response' empty under format=json unless think=False."""
    mock_urlopen.return_value.__enter__.return_value = io.BytesIO(
        json.dumps({"response": '{"suggestion": "Fixed."}'}).encode()
    )
    resp = client.post("/improve", json={"text": "he go to store", "backend": "local"})
    assert resp.status_code == 200
    sent = json.loads(mock_urlopen.call_args[0][0].data)
    assert sent["think"] is False


@patch("server.backends.urllib.request.urlopen")
def test_empty_model_response_reports_the_model_name(mock_urlopen, client):
    """An empty response must not surface as a bare JSONDecodeError."""
    mock_urlopen.return_value.__enter__.return_value = io.BytesIO(
        json.dumps({"response": "", "thinking": "...reasoning..."}).encode()
    )
    resp = client.post(
        "/improve",
        json={"text": "he go to store", "backend": "local", "model": "qwen3.5:9b"},
    )
    assert resp.status_code == 500
    error = resp.json()["error"]
    assert "qwen3.5:9b" in error
    assert "empty response" in error


# ---------------------------------------------------------------------------
# Malformed model output
# ---------------------------------------------------------------------------

def _local_response(client, raw, model="granite3.1-dense:2b"):
    """Drive /improve with a canned Ollama response body."""
    with patch("server.backends.urllib.request.urlopen") as mock_urlopen:
        mock_urlopen.return_value.__enter__.return_value = io.BytesIO(
            json.dumps({"response": raw}).encode()
        )
        return client.post(
            "/improve",
            json={"text": "he go to store", "backend": "local", "model": model},
        )


def test_missing_suggestion_field_names_the_model_and_the_keys(client):
    """granite3.1-dense answers with its own key names, never 'suggestion'."""
    resp = _local_response(client, '{"sentence": "He went to the store."}')
    assert resp.status_code == 500
    error = resp.json()["error"]
    assert "granite3.1-dense:2b" in error
    assert "sentence" in error


def test_missing_suggestion_field_lists_every_key(client):
    resp = _local_response(client, '{"greeting": "Hello", "world": "world"}')
    assert resp.status_code == 500
    error = resp.json()["error"]
    assert "greeting, world" in error


def test_empty_suggestion_names_the_model(client):
    resp = _local_response(client, '{"suggestion": "   "}')
    assert resp.status_code == 500
    assert "granite3.1-dense:2b" in resp.json()["error"]


def test_non_string_suggestion_names_the_model(client):
    resp = _local_response(client, '{"suggestion": ["a", "b"]}')
    assert resp.status_code == 500
    error = resp.json()["error"]
    assert "granite3.1-dense:2b" in error
    assert "list" in error


def test_non_object_json_names_the_model(client):
    resp = _local_response(client, '["He went to the store."]')
    assert resp.status_code == 500
    assert "granite3.1-dense:2b" in resp.json()["error"]


def test_invalid_json_names_the_model(client):
    resp = _local_response(client, "He went to the store.")
    assert resp.status_code == 500
    error = resp.json()["error"]
    assert "granite3.1-dense:2b" in error
    assert "valid JSON" in error


def test_fenced_json_is_still_accepted(client):
    """Code fences are stripped before parsing — that must keep working."""
    resp = _local_response(client, '```json\n{"suggestion": "He went to the store."}\n```')
    assert resp.status_code == 200
    assert resp.json()["suggestions"] == ["He went to the store."]


# ---------------------------------------------------------------------------
# Debug log path safety
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("session_id", [
    "../escaped",
    "../../tmp/escaped",
    "/tmp/escaped",
    "a/b",
    "a.b",
    "",
    "x" * 65,
])
def test_debug_log_rejects_session_ids_that_are_not_plain_names(
    client, monkeypatch, tmp_path, session_id
):
    log_dir = tmp_path / "logs" / "debug"
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG", "1")
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG_DIR", str(log_dir))

    resp = client.post(
        "/debug-log", json={"session_id": session_id, "event": "e", "payload": {}}
    )
    assert resp.status_code == 400
    assert not any(tmp_path.rglob("*.jsonl"))


def test_improve_rejects_a_traversing_debug_session_id(client, monkeypatch, tmp_path):
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG", "1")
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG_DIR", str(tmp_path / "logs"))
    resp = client.post(
        "/improve",
        json={"text": "he go to store", "backend": "fake", "debug_session_id": "../x"},
    )
    assert resp.status_code == 400
    assert not any(tmp_path.rglob("*.jsonl"))


def test_extension_style_session_ids_are_accepted(client, monkeypatch, tmp_path):
    """Both id shapes content.js generates: randomUUID() and its fallback."""
    log_dir = tmp_path / "logs"
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG", "1")
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG_DIR", str(log_dir))
    for sid in ("0a01fa8b-8931-4695-af7e-0aa5e36cc408", "gramma2-1765440000000-9f3a2b1c"):
        resp = client.post("/debug-log", json={"session_id": sid, "event": "e"})
        assert resp.status_code == 200
        assert (log_dir / f"{sid}.jsonl").exists()


def test_append_debug_record_refuses_unsafe_ids_from_any_caller(monkeypatch, tmp_path):
    from server.debug_log import append_debug_record

    monkeypatch.setenv("GRAMMA2_DEBUG_LOG", "1")
    monkeypatch.setenv("GRAMMA2_DEBUG_LOG_DIR", str(tmp_path / "logs"))
    with pytest.raises(ValueError):
        append_debug_record(str(tmp_path / "outside"), "e", {})
    assert not any(tmp_path.rglob("*.jsonl"))


# ---------------------------------------------------------------------------
# Codex runs without tools
# ---------------------------------------------------------------------------

def _run_codex_capturing_command(stdout='{"suggestion": "He went."}'):
    from server.backends import call_codex

    seen = {}

    def fake_run(cmd, **kwargs):
        seen["cmd"] = cmd
        seen["cwd"] = kwargs.get("cwd")
        return subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")

    with patch("server.backends.subprocess.run", side_effect=fake_run):
        result = call_codex("he go")
    return result, seen


def test_codex_never_runs_without_its_sandbox():
    result, seen = _run_codex_capturing_command()
    cmd = seen["cmd"]
    assert result == "He went."
    assert "--dangerously-bypass-approvals-and-sandbox" not in cmd
    assert cmd[cmd.index("--sandbox") + 1] == "read-only"
    assert "--ignore-user-config" in cmd
    assert "--ignore-rules" in cmd


def test_codex_has_its_command_tools_disabled():
    _, seen = _run_codex_capturing_command()
    cmd = seen["cmd"]
    disabled = {cmd[i + 1] for i, arg in enumerate(cmd) if arg == "--disable"}
    assert {"shell_tool", "unified_exec", "code_mode_host", "apps", "plugins",
            "browser_use", "computer_use"} <= disabled
    assert 'web_search="disabled"' in cmd


def test_codex_runs_in_an_empty_throwaway_directory():
    import os

    _, seen = _run_codex_capturing_command()
    workdir = seen["cwd"]
    assert workdir and os.path.basename(workdir).startswith("gramma2-codex-")
    assert seen["cmd"][seen["cmd"].index("-C") + 1] == workdir
    # Removed afterwards, so nothing persists between requests.
    assert not os.path.exists(workdir)


def test_codex_prompt_goes_through_stdin_not_argv():
    from server.backends import call_codex

    with patch("server.backends.subprocess.run") as run:
        run.return_value = subprocess.CompletedProcess([], 0, stdout='{"suggestion": "x y"}', stderr="")
        call_codex("$(touch /tmp/pwned) ; rm -rf ~")
    cmd = run.call_args.args[0]
    assert not any("pwned" in part for part in cmd)
    assert "$(touch /tmp/pwned)" in run.call_args.kwargs["input"]
    assert cmd[-1] == "-"


# ---------------------------------------------------------------------------
# Startup
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("configured", ["", "short"])
def test_server_refuses_to_start_without_a_usable_key(monkeypatch, configured):
    from server import main as server_main

    monkeypatch.setenv("GRAMMA2_API_KEY", configured)
    with patch.object(server_main, "warmup_model") as warmup, \
         patch.object(server_main.uvicorn, "run") as run:
        with pytest.raises(SystemExit) as exc:
            server_main.main()
    assert exc.value.code == 1
    warmup.assert_not_called()
    run.assert_not_called()

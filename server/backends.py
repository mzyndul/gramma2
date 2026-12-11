import json
import os
import subprocess
import sys
import tempfile
import threading
import urllib.error
import urllib.request

from .debug_log import append_debug_record
from .prompt import PROMPT_TEMPLATE, get_prompt_template

OLLAMA_URL = os.environ.get("GRAMMA2_OLLAMA_URL", "http://localhost:11434")
OLLAMA_MODEL = os.environ.get("GRAMMA2_OLLAMA_MODEL", "granite4:tiny-h")
CODEX_MODEL = os.environ.get("GRAMMA2_CODEX_MODEL", "gpt-5.6-sol")

BACKENDS = {"local", "codex", "fake"}

# Longest model name Ollama will realistically carry; also caps what a caller
# can push into a request body.
MAX_MODEL_NAME_LENGTH = 200


class OllamaUnavailable(Exception):
    """Ollama could not be reached or refused to list its models."""


def model_label(name: str) -> str:
    """Drop the registry path and the tag.

    'hf.co/mitkox/FastContext-1.0-4B-RL-Q4_K_M-GGUF:latest' -> 'FastContext-1.0-4B-RL-Q4_K_M-GGUF'
    """
    short = name.rsplit("/", 1)[-1]
    return short.split(":", 1)[0] or name


def short_model_label(name: str) -> str:
    """As model_label, but also cut at the first '-'.

    'SpeakLeash/bielik-11b-v3.0-instruct:Q6_K' -> 'bielik'
    """
    return model_label(name).split("-", 1)[0] or model_label(name)


def _labels_for(names: list[str]) -> dict[str, str]:
    """Label each model as briefly as stays unambiguous.

    Tries the short form first, then the tag-stripped form, then the full name,
    so tab labels only grow where they would otherwise collide. 'gemma:7b' and
    'gemma:latest' collide at every level and end up as full names, while
    'qwen3.5-cc:latest' and 'qwen3.5:9b' are separated one level up.
    """
    resolved: dict[str, str] = {}
    pending = list(names)
    for level in (short_model_label, model_label, lambda n: n):
        counts: dict[str, int] = {}
        for name in pending:
            counts[level(name)] = counts.get(level(name), 0) + 1
        taken = set(resolved.values())
        still_pending = []
        for name in pending:
            label = level(name)
            if counts[label] == 1 and label not in taken:
                resolved[name] = label
            else:
                still_pending.append(name)
        pending = still_pending
        if not pending:
            break
    for name in pending:
        resolved[name] = name
    return resolved


def list_ollama_models() -> list[dict[str, str]]:
    """Return the models Ollama has pulled, as [{"name": ..., "label": ...}]."""
    req = urllib.request.Request(f"{OLLAMA_URL}/api/tags")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        raise OllamaUnavailable(f"Ollama returned HTTP {e.code} for /api/tags") from e
    except Exception as e:
        raise OllamaUnavailable(f"Cannot reach Ollama at {OLLAMA_URL}: {e}") from e

    names = [m["name"] for m in data.get("models", []) if m.get("name")]
    labels = _labels_for(names)
    # Sort by what the user actually sees, case-insensitively, so the popup list
    # is not shuffled by registry prefixes or capitalisation.
    names.sort(key=lambda n: (labels[n].lower(), n))
    return [{"name": n, "label": labels[n]} for n in names]


def _parse_suggestion(output: str, *, model: str | None = None) -> str:
    if output.startswith("```json"):
        output = output[len("```json"):]
    if output.startswith("```"):
        output = output[len("```"):]
    if output.endswith("```"):
        output = output[:-len("```")]
    output = output.strip()

    # Any model can be picked from the popup, so a model that ignores the output
    # format is a routine failure. Name it, and say what it sent instead.
    where = f"Model '{model}'" if model else "The backend"
    try:
        data = json.loads(output)
    except json.JSONDecodeError as e:
        raise ValueError(f"{where} did not return valid JSON: {e}") from e

    if not isinstance(data, dict):
        raise ValueError(
            f"{where} returned {type(data).__name__} JSON, "
            f"expected an object with a 'suggestion' field"
        )
    if "suggestion" not in data:
        keys = ", ".join(sorted(data)) or "none"
        raise ValueError(
            f"{where} returned JSON without a 'suggestion' field (got keys: {keys})"
            f" — it may be too small to follow the output format"
        )
    suggestion = data["suggestion"]
    if not isinstance(suggestion, str) or not suggestion.strip():
        raise ValueError(
            f"{where} returned an empty or non-string 'suggestion' "
            f"({type(suggestion).__name__})"
        )
    return suggestion


def call_local(
    text: str,
    *,
    model: str | None = None,
    debug_session_id: str | None = None,
    debug_request_id: str | None = None,
) -> str:
    model = model or OLLAMA_MODEL
    prompt_text = PROMPT_TEMPLATE.format(text=text)
    payload = json.dumps({
        "model": model,
        "prompt": prompt_text,
        "stream": False,
        "format": "json",
        # Reasoning models put everything in "thinking" and leave "response"
        # empty when format=json. Non-reasoning models accept this and ignore it.
        "think": False,
    }).encode()

    req = urllib.request.Request(
        f"{OLLAMA_URL}/api/generate",
        data=payload,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            result = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        # A model that is not pulled is a 404 here; without this the caller
        # would see a bare KeyError on result["response"].
        detail = e.read().decode(errors="replace").strip()
        raise RuntimeError(
            f"Ollama rejected model '{model}' (HTTP {e.code}): {detail or e.reason}"
        ) from e

    raw_output = result.get("response", "")
    append_debug_record(
        debug_session_id,
        "model_raw_response",
        {
            "request_id": debug_request_id,
            "backend": "local",
            "model": model,
            "text": text,
            "raw_output": raw_output,
        },
    )
    if not raw_output.strip():
        # Reasoning models still do this despite think=False; say which model
        # rather than letting json.loads("") raise a bare JSONDecodeError.
        raise RuntimeError(
            f"Model '{model}' returned an empty response — it is likely a "
            f"reasoning model that is not usable with JSON output."
        )
    return _parse_suggestion(raw_output, model=model)


# Codex features that hand the model a tool. Correcting grammar needs none of
# them, and each one is a way for injected text to act on this machine.
CODEX_DISABLED_FEATURES = (
    "shell_tool",
    "unified_exec",
    "code_mode_host",
    "apps",
    "plugins",
    "browser_use",
    "browser_use_external",
    "computer_use",
    "in_app_browser",
    "hooks",
    "goals",
    "image_generation",
    "multi_agent",
    "view_image",
)

# Most Codex processes alive at once, across all requests.
MAX_CONCURRENT_CODEX = 3
_codex_slots = threading.BoundedSemaphore(MAX_CONCURRENT_CODEX)


def codex_command(workdir: str) -> list[str]:
    """Build the `codex exec` command line: a model call with no usable tools.

    Defence in depth, since no single switch removes every tool:
    - --sandbox read-only: anything that does run cannot write or use the network.
    - --ignore-user-config / --ignore-rules: skip ~/.codex config, so MCP
      servers, plugins and approval rules set up for interactive use do not apply.
    - --disable ...: remove the tools themselves.
    """
    cmd = [
        "codex", "exec",
        "--skip-git-repo-check",
        "--ephemeral",
        "--ignore-user-config",
        "--ignore-rules",
        "--sandbox", "read-only",
        "-C", workdir,
        "-c", 'web_search="disabled"',
    ]
    for feature in CODEX_DISABLED_FEATURES:
        cmd += ["--disable", feature]
    cmd += ["-m", CODEX_MODEL, "-"]
    return cmd


def call_codex(
    text: str,
    *,
    context: str | None = None,
    debug_session_id: str | None = None,
    debug_request_id: str | None = None,
) -> str:
    template = get_prompt_template(context)
    prompt_text = template.format(text=text)
    # The text comes from whatever page the user is on, so it can carry a prompt
    # injection. Run in an empty directory so there is nothing nearby to read.
    with _codex_slots, tempfile.TemporaryDirectory(prefix="gramma2-codex-") as workdir:
        proc = subprocess.run(
            codex_command(workdir),
            input=prompt_text,
            capture_output=True, text=True, timeout=60,
            cwd=workdir,
        )
    if proc.returncode != 0:
        raise RuntimeError(f"Codex failed (exit {proc.returncode}): {proc.stderr.strip()}")
    if not proc.stdout.strip():
        # Empty stdout would otherwise reach json.loads("") and surface as a
        # JSONDecodeError that says nothing about which model failed.
        raise RuntimeError(
            f"Codex returned no output for model '{CODEX_MODEL}': {proc.stderr.strip()}"
        )
    append_debug_record(
        debug_session_id,
        "model_raw_response",
        {
            "request_id": debug_request_id,
            "backend": "codex",
            "text": text,
            "raw_output": proc.stdout,
        },
    )
    return _parse_suggestion(proc.stdout, model=CODEX_MODEL)


def call_fake(
    text: str,
    *,
    debug_session_id: str | None = None,
    debug_request_id: str | None = None,
) -> str:
    return f"Fixed: {text}"


def get_backend(name: str):
    backends = {"local": call_local, "codex": call_codex, "fake": call_fake}
    if name not in backends:
        raise ValueError(f"unknown backend: {name}")
    return backends[name]


def model_for_backend(backend: str) -> str:
    if backend == "local":
        return OLLAMA_MODEL
    if backend == "codex":
        return CODEX_MODEL
    return "fake"


def warmup_model() -> None:
    print(f"Warming up Ollama model '{OLLAMA_MODEL}' at {OLLAMA_URL}...", flush=True)
    payload = json.dumps({
        "model": OLLAMA_MODEL,
        "prompt": "Hi",
        "stream": False,
    }).encode()
    req = urllib.request.Request(
        f"{OLLAMA_URL}/api/generate",
        data=payload,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            resp.read()
        print(f"Ollama ready: model '{OLLAMA_MODEL}' loaded.", flush=True)
    except urllib.error.HTTPError as e:
        # Ollama answers, so the server is up — the request itself was rejected.
        # A missing model is a 404 with {"error": "model '...' not found"}.
        detail = e.read().decode(errors="replace").strip()
        print(f"\nERROR: Ollama rejected the warmup request (HTTP {e.code})", flush=True)
        print(f"  Details: {detail or e.reason}", flush=True)
        if e.code == 404:
            print(f"\n  Ollama is running, but model '{OLLAMA_MODEL}' is not pulled:", flush=True)
            print(f"    ollama pull {OLLAMA_MODEL}", flush=True)
            print(f"\n  Or point Gramma2 at a model you already have:", flush=True)
            print(f"    ollama ls", flush=True)
            print(f"    export GRAMMA2_OLLAMA_MODEL=<name>\n", flush=True)
        sys.exit(1)
    except Exception as e:
        print(f"\nERROR: Cannot reach Ollama at {OLLAMA_URL}", flush=True)
        print(f"  Details: {e}", flush=True)
        print(f"\n  Make sure Ollama is running:", flush=True)
        print(f"    ollama serve\n", flush=True)
        sys.exit(1)


_codex_available: bool | None = None


def codex_available() -> bool:
    """Cached view of check_codex_available(), for use on the request path.

    Probing spawns a subprocess, which is far too costly to repeat per request.
    """
    global _codex_available
    if _codex_available is None:
        _codex_available = check_codex_available()
    return _codex_available


def check_codex_available() -> bool:
    global _codex_available
    try:
        proc = subprocess.run(
            ["codex", "--version"],
            capture_output=True, text=True, timeout=5,
        )
        if proc.returncode == 0:
            version = proc.stdout.strip()
            print(f"Codex CLI available: {version}", flush=True)
            _codex_available = True
            return True
    except FileNotFoundError:
        pass
    except Exception:
        pass
    print("Codex CLI not found (optional — Ollama will be the default backend).", flush=True)
    _codex_available = False
    return False

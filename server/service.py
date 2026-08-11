import logging
import time
from concurrent.futures import ThreadPoolExecutor

from .backends import get_backend, model_for_backend
from .cache import ImproveCache

log = logging.getLogger("gramma2")

_cache = ImproveCache()


def clear_cache() -> None:
    _cache.clear()


MIN_TEXT_LENGTH = 3  # skip LLM for text shorter than this


def improve_single(
    text: str,
    backend: str,
    *,
    model: str | None = None,
    context: str | None = None,
    debug_session_id: str | None = None,
    debug_request_id: str | None = None,
) -> str:
    stripped = text.strip()
    if len(stripped) < MIN_TEXT_LENGTH:
        log.info("SKIP SHORT [%s] %r — returning as-is", backend, stripped)
        return text

    # An explicit model only means anything for Ollama; codex/fake keep theirs.
    resolved_model = model if (backend == "local" and model) else model_for_backend(backend)
    preview = text[:60].replace("\n", " ")

    cached = _cache.get(text, backend, resolved_model)
    if cached is not None:
        log.info("CACHE HIT  [%s/%s] %r", backend, resolved_model, preview)
        return cached

    log.info("CACHE MISS [%s/%s] %r — calling backend...", backend, resolved_model, preview)
    start = time.monotonic()
    fn = get_backend(backend)
    # Only Codex supports context-aware prompts
    kwargs = dict(
        debug_session_id=debug_session_id,
        debug_request_id=debug_request_id,
    )
    if backend == "codex" and context:
        kwargs["context"] = context
    if backend == "local" and model:
        kwargs["model"] = model
    suggestion = fn(text, **kwargs)
    elapsed = time.monotonic() - start
    log.info("GENERATED  [%s/%s] %.1fs %r", backend, resolved_model, elapsed, preview)

    _cache.put(text, backend, resolved_model, suggestion)
    return suggestion


def improve_batch(
    sentences: list[str],
    backend: str,
    *,
    model: str | None = None,
    debug_session_id: str | None = None,
    debug_request_id: str | None = None,
) -> list[dict]:
    max_workers = min(3, len(sentences))
    with ThreadPoolExecutor(max_workers=max_workers) as executor:
        futures = [
            executor.submit(
                improve_single,
                s,
                backend,
                model=model,
                debug_session_id=debug_session_id,
                debug_request_id=debug_request_id,
            )
            for s in sentences
        ]
        return [
            {"original": sentences[i], "suggestion": futures[i].result()}
            for i in range(len(sentences))
        ]

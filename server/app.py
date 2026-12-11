import logging
from typing import Annotated, Any

from fastapi import Depends, FastAPI, Header, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .backends import (
    BACKENDS,
    MAX_MODEL_NAME_LENGTH,
    OllamaUnavailable,
    codex_available,
    list_ollama_models,
)
from .debug_log import append_debug_record, debug_logging_enabled
from .security import (
    API_KEY_HEADER,
    DEBUG_ID_PATTERN,
    MAX_BATCH_SENTENCES,
    MAX_BODY_BYTES,
    MAX_DEBUG_ID_LENGTH,
    MAX_TEXT_LENGTH,
    AuthError,
    allowed_hosts,
    check_api_key,
)
from .service import improve_single, improve_batch

log = logging.getLogger("gramma2")


def require_api_key(
    key: Annotated[str | None, Header(alias=API_KEY_HEADER)] = None,
) -> None:
    check_api_key(key)


# No CORS middleware, on purpose: the extension calls from its service worker
# and popup, whose host_permissions already exempt them from CORS. Allowing
# origins here would only let web pages read the responses.
# The interactive docs are off too — they are unauthenticated routes.
app = FastAPI(
    title="Gramma2",
    dependencies=[Depends(require_api_key)],
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)

# Rejects DNS rebinding: a page on attacker.example that resolves to 127.0.0.1
# still sends Host: attacker.example.
app.add_middleware(TrustedHostMiddleware, allowed_hosts=allowed_hosts())


@app.middleware("http")
async def limit_body_size(request: Request, call_next):
    length = request.headers.get("content-length")
    if length is not None and (not length.isdigit() or int(length) > MAX_BODY_BYTES):
        return JSONResponse(status_code=413, content={"error": "request body too large"})
    return await call_next(request)


@app.exception_handler(AuthError)
async def auth_exception_handler(request, exc: AuthError):
    return JSONResponse(status_code=exc.status_code, content={"error": exc.message})


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request, exc):
    return JSONResponse(status_code=400, content={"error": "invalid request"})


DebugId = Annotated[
    str | None,
    Field(default=None, max_length=MAX_DEBUG_ID_LENGTH, pattern=DEBUG_ID_PATTERN),
]
Sentence = Annotated[str, Field(max_length=MAX_TEXT_LENGTH)]


class ImproveRequest(BaseModel):
    text: str = Field(default="", max_length=MAX_TEXT_LENGTH)
    backend: str = "local"
    # Ollama model to use. Omitted means the server's GRAMMA2_OLLAMA_MODEL.
    model: str | None = Field(default=None, max_length=MAX_MODEL_NAME_LENGTH)
    context: str | None = Field(default=None, max_length=50)
    debug_session_id: DebugId = None
    debug_request_id: str | None = Field(default=None, max_length=MAX_DEBUG_ID_LENGTH)


class BatchRequest(BaseModel):
    sentences: list[Sentence] = Field(default=[], max_length=MAX_BATCH_SENTENCES)
    backend: str = "local"
    model: str | None = Field(default=None, max_length=MAX_MODEL_NAME_LENGTH)
    debug_session_id: DebugId = None
    debug_request_id: str | None = Field(default=None, max_length=MAX_DEBUG_ID_LENGTH)


class DebugLogRequest(BaseModel):
    session_id: str = Field(max_length=MAX_DEBUG_ID_LENGTH, pattern=DEBUG_ID_PATTERN)
    event: str = Field(max_length=100)
    payload: dict[str, Any] = {}
    timestamp: str | None = Field(default=None, max_length=64)


def append_backend_debug_log(
    session_id: str | None,
    event: str,
    payload: dict[str, Any],
    *,
    timestamp: str | None = None,
) -> None:
    append_debug_record(session_id, event, payload, timestamp=timestamp)


@app.get("/models")
def handle_models():
    """List the Ollama models available as tabs, plus whether Codex is usable."""
    try:
        models = list_ollama_models()
    except OllamaUnavailable as e:
        log.warning("GET /models — %s", e)
        return JSONResponse(
            status_code=503,
            content={"error": str(e), "codex_available": codex_available()},
        )
    return {"models": models, "codex_available": codex_available()}


@app.post("/improve")
def handle_improve(req: ImproveRequest):
    if not req.text or not req.text.strip():
        return JSONResponse(
            status_code=400,
            content={"error": "text field is required and must not be empty"},
        )
    if req.backend not in BACKENDS:
        return JSONResponse(
            status_code=400,
            content={"error": f"unknown backend: {req.backend}"},
        )
    try:
        append_backend_debug_log(
            req.debug_session_id,
            "improve_request",
            {
                "request_id": req.debug_request_id,
                "backend": req.backend,
                "text": req.text,
            },
        )
        suggestion = improve_single(
            req.text,
            req.backend,
            model=req.model,
            context=req.context,
            debug_session_id=req.debug_session_id,
            debug_request_id=req.debug_request_id,
        )
        append_backend_debug_log(
            req.debug_session_id,
            "improve_response",
            {
                "request_id": req.debug_request_id,
                "backend": req.backend,
                "text": req.text,
                "suggestions": [suggestion],
            },
        )
        fmt = "html" if req.backend == "codex" and req.context else "text"
        return {"suggestions": [suggestion], "format": fmt}
    except Exception as e:
        append_backend_debug_log(
            req.debug_session_id,
            "improve_response",
            {
                "request_id": req.debug_request_id,
                "backend": req.backend,
                "text": req.text,
                "error": str(e),
            },
        )
        log.exception("ERROR /improve [%s] %r", req.backend, req.text[:60])
        return JSONResponse(status_code=500, content={"error": str(e)})


@app.post("/improve-batch")
def handle_improve_batch(req: BatchRequest):
    if not req.sentences:
        return JSONResponse(
            status_code=400,
            content={"error": "sentences must be a non-empty list"},
        )
    for item in req.sentences:
        if not isinstance(item, str) or not item.strip():
            return JSONResponse(
                status_code=400,
                content={"error": "each sentence must be a non-empty string"},
            )
    if req.backend not in BACKENDS:
        return JSONResponse(
            status_code=400,
            content={"error": f"unknown backend: {req.backend}"},
        )
    try:
        append_backend_debug_log(
            req.debug_session_id,
            "improve_batch_request",
            {
                "request_id": req.debug_request_id,
                "backend": req.backend,
                "sentences": req.sentences,
            },
        )
        results = improve_batch(
            req.sentences,
            req.backend,
            model=req.model,
            debug_session_id=req.debug_session_id,
            debug_request_id=req.debug_request_id,
        )
        append_backend_debug_log(
            req.debug_session_id,
            "improve_batch_response",
            {
                "request_id": req.debug_request_id,
                "backend": req.backend,
                "results": results,
            },
        )
        return {"results": results}
    except Exception as e:
        append_backend_debug_log(
            req.debug_session_id,
            "improve_batch_response",
            {
                "request_id": req.debug_request_id,
                "backend": req.backend,
                "sentences": req.sentences,
                "error": str(e),
            },
        )
        log.exception("ERROR /improve-batch [%s] %d sentences", req.backend, len(req.sentences))
        return JSONResponse(status_code=500, content={"error": str(e)})


@app.post("/debug-log")
def handle_debug_log(req: DebugLogRequest):
    if not debug_logging_enabled():
        return JSONResponse(status_code=404, content={"error": "debug logging is disabled"})
    if not req.session_id.strip():
        return JSONResponse(status_code=400, content={"error": "session_id is required"})
    if not req.event.strip():
        return JSONResponse(status_code=400, content={"error": "event is required"})
    try:
        append_debug_record(
            req.session_id,
            req.event,
            req.payload,
            timestamp=req.timestamp,
        )
        return {"ok": True}
    except Exception as e:
        log.exception("ERROR /debug-log [%s] %s", req.session_id, req.event)
        return JSONResponse(status_code=500, content={"error": str(e)})

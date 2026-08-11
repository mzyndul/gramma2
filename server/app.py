import logging
from typing import Any

from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .backends import (
    BACKENDS,
    MAX_MODEL_NAME_LENGTH,
    OllamaUnavailable,
    codex_available,
    list_ollama_models,
)
from .debug_log import append_debug_record, debug_logging_enabled
from .service import improve_single, improve_batch

log = logging.getLogger("gramma2")

app = FastAPI(title="Gramma2")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request, exc):
    return JSONResponse(status_code=400, content={"error": "invalid request"})


class ImproveRequest(BaseModel):
    text: str = ""
    backend: str = "local"
    # Ollama model to use. Omitted means the server's GRAMMA2_OLLAMA_MODEL.
    model: str | None = Field(default=None, max_length=MAX_MODEL_NAME_LENGTH)
    context: str | None = None
    debug_session_id: str | None = None
    debug_request_id: str | None = None


class BatchRequest(BaseModel):
    sentences: list[str] = []
    backend: str = "local"
    model: str | None = Field(default=None, max_length=MAX_MODEL_NAME_LENGTH)
    debug_session_id: str | None = None
    debug_request_id: str | None = None


class DebugLogRequest(BaseModel):
    session_id: str
    event: str
    payload: dict[str, Any] = {}
    timestamp: str | None = None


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

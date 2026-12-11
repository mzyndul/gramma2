import json
import os
from datetime import datetime, timezone
from pathlib import Path
from threading import Lock
from typing import Any

from .security import is_safe_debug_id

_debug_log_lock = Lock()
DEBUG_LOG_ENV = "GRAMMA2_DEBUG_LOG"
DEBUG_LOG_DIR_ENV = "GRAMMA2_DEBUG_LOG_DIR"


def debug_logging_enabled() -> bool:
    return os.getenv(DEBUG_LOG_ENV, "").strip() == "1"


def debug_log_dir() -> Path:
    return Path(os.getenv(DEBUG_LOG_DIR_ENV, "logs"))


def append_debug_record(
    session_id: str | None,
    event: str,
    payload: dict[str, Any],
    *,
    timestamp: str | None = None,
) -> None:
    if not debug_logging_enabled() or not session_id or not session_id.strip():
        return
    # The id becomes a file name. The API already validates it; this guards
    # every other caller, so nothing can write outside the log directory.
    if not is_safe_debug_id(session_id):
        raise ValueError("invalid debug session id")

    log_dir = debug_log_dir()
    log_dir.mkdir(parents=True, exist_ok=True)
    record = {
        "timestamp": timestamp or datetime.now(timezone.utc).isoformat(),
        "session_id": session_id,
        "event": event,
        "payload": payload,
    }
    path = log_dir / f"{session_id}.jsonl"
    with _debug_log_lock:
        with path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")

"""Who may talk to the server, and how much they may send.

The server listens on 127.0.0.1, but that alone does not keep web pages out:
any page the browser opens can send requests to localhost, and DNS rebinding
can make an attacker's hostname resolve to 127.0.0.1. Every request therefore
has to carry a shared secret that only the extension knows, and name a local
Host.
"""

import hmac
import os
import re

API_KEY_ENV = "GRAMMA2_API_KEY"
API_KEY_HEADER = "X-Gramma2-Key"
# Short enough to paste, long enough that guessing it is hopeless.
MIN_API_KEY_LENGTH = 16

ALLOWED_HOSTS_ENV = "GRAMMA2_ALLOWED_HOSTS"
DEFAULT_ALLOWED_HOSTS = "127.0.0.1,localhost"

# Request size caps. The extension sends at most a few hundred characters per
# block; these leave room for pasted documents and Jira HTML while stopping a
# caller from queueing unbounded LLM work.
MAX_TEXT_LENGTH = 20_000
MAX_BATCH_SENTENCES = 200
MAX_BODY_BYTES = 1_000_000
MAX_DEBUG_ID_LENGTH = 64

# Debug session ids become file names, so allow nothing that can leave the log
# directory: no slashes, no dots, no absolute paths.
DEBUG_ID_PATTERN = r"^[A-Za-z0-9_-]{1,64}$"
_DEBUG_ID_RE = re.compile(DEBUG_ID_PATTERN)


class AuthError(Exception):
    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def configured_api_key() -> str:
    # Read per call rather than at import, so tests and restarts see changes.
    return os.environ.get(API_KEY_ENV, "").strip()


def api_key_problem() -> str | None:
    """Why the configured key is unusable, or None when it is fine."""
    key = configured_api_key()
    if not key:
        return f"{API_KEY_ENV} is not set"
    if len(key) < MIN_API_KEY_LENGTH:
        return f"{API_KEY_ENV} must be at least {MIN_API_KEY_LENGTH} characters"
    return None


def check_api_key(given: str | None) -> None:
    """Raise AuthError unless `given` matches the configured key.

    Fails closed: a server without a usable key answers nothing at all.
    """
    if api_key_problem():
        raise AuthError(503, "server has no API key configured")
    expected = configured_api_key()
    # compare_digest takes the same time however much of the key matches.
    if not given or not hmac.compare_digest(given.encode(), expected.encode()):
        raise AuthError(401, "invalid or missing API key")


def allowed_hosts() -> list[str]:
    raw = os.environ.get(ALLOWED_HOSTS_ENV, DEFAULT_ALLOWED_HOSTS)
    return [h.strip() for h in raw.split(",") if h.strip()]


def is_safe_debug_id(value: str | None) -> bool:
    return bool(value) and bool(_DEBUG_ID_RE.fullmatch(value))

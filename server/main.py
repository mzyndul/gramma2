import logging
import sys

import uvicorn

from .backends import warmup_model, check_codex_available, OLLAMA_MODEL, CODEX_MODEL
from .security import API_KEY_ENV, api_key_problem


def main():
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(name)s] %(message)s",
        datefmt="%H:%M:%S",
    )
    problem = api_key_problem()
    if problem:
        # Refuse to start rather than serve without a key: any web page could
        # then drive the backends.
        print(f"\nERROR: {problem}.", flush=True)
        print("  Generate a key and export it before starting the server:", flush=True)
        print('    python3 -c "import secrets; print(secrets.token_urlsafe(32))"', flush=True)
        print(f"    export {API_KEY_ENV}=<key>", flush=True)
        print("  Then paste the same key into the Gramma2 popup.\n", flush=True)
        sys.exit(1)
    warmup_model()
    has_codex = check_codex_available()

    backends = [f"local ({OLLAMA_MODEL})"]
    if has_codex:
        backends.append(f"codex ({CODEX_MODEL})")
    backends.append("fake")

    print(f"Gramma2 server starting on http://127.0.0.1:8555", flush=True)
    print(f"Backends: {', '.join(backends)}", flush=True)
    uvicorn.run("server.app:app", host="127.0.0.1", port=8555)


if __name__ == "__main__":
    main()

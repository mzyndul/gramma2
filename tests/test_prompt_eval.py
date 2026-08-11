import json
import os
import urllib.request

import pytest

from server.backends import OLLAMA_MODEL, OLLAMA_URL, call_local


pytestmark = pytest.mark.skipif(
    os.environ.get("GRAMMA2_LIVE_PROMPT_EVAL") != "1",
    reason="live prompt eval requires GRAMMA2_LIVE_PROMPT_EVAL=1 and a running Ollama model",
)


CASES = [
    "Me and her was discussing about the best solutions for hours.",
    "The informations what we received yesterday was very confusing for everyone.",
    "He dont believed that the results could be achieved so fastly.",
]


def _ollama_json(prompt: str) -> dict:
    payload = json.dumps({
        "model": OLLAMA_MODEL,
        "prompt": prompt,
        "stream": False,
        "format": "json",
    }).encode()
    req = urllib.request.Request(
        f"{OLLAMA_URL}/api/generate",
        data=payload,
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        result = json.loads(resp.read())
    return json.loads(result["response"])


def _judge(original: str, suggestion: str) -> dict:
    prompt = f"""\
You are judging a grammar assistant output.

Compare the original text and the candidate suggestion.
Score each text from 1 to 5 for grammar, clarity, and natural phrasing.
The candidate should score higher if it fixes grammar, word choice, or awkward phrasing.
Set meaning_preserved to false only if the candidate changes the intended meaning or adds new facts.
Expanding contractions, fixing verb tense, and replacing ungrammatical adverbs with natural ones
preserve meaning when the same idea remains.

Calibration examples:
- Original: He dont believed that the results could be achieved so fastly.
- Candidate: He did not believe that the results could be achieved so quickly.
- Expected: {{"original_score": 1, "candidate_score": 5, "meaning_preserved": true}}

- Original: The server crashed yesterday.
- Candidate: The server will crash tomorrow.
- Expected: {{"original_score": 5, "candidate_score": 5, "meaning_preserved": false}}

Return ONLY valid JSON:
{{
  "original_score": 1,
  "candidate_score": 1,
  "meaning_preserved": true,
  "reason": "short reason"
}}

Original:
{original}

Candidate:
{suggestion}
"""
    return _ollama_json(prompt)


def test_live_prompt_eval_prefers_generated_suggestions():
    failures = []

    for original in CASES:
        suggestion = call_local(original)
        judgment = _judge(original, suggestion)
        original_score = int(judgment.get("original_score", 0))
        candidate_score = int(judgment.get("candidate_score", 0))
        meaning_preserved = bool(judgment.get("meaning_preserved"))
        if candidate_score <= original_score or not meaning_preserved:
            failures.append({
                "original": original,
                "suggestion": suggestion,
                "judgment": judgment,
            })

    assert not failures

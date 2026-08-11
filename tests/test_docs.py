"""Guards against the README drifting away from what the extension looks like.

These are plain file checks — no browser, no server — so they run everywhere the
unit tests do, including a shallow CI checkout.
"""

import json
import re
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "tools"))

REGENERATE = "python3 tools/make_screenshots.py"


def _lock():
    lock_file = REPO / "tools" / "screenshots.lock"
    if not lock_file.exists():
        pytest.fail(f"tools/screenshots.lock is missing — run: {REGENERATE}")
    return json.loads(lock_file.read_text(encoding="utf-8"))


def test_screenshots_are_not_stale():
    """The committed screenshots must match the code that produced them."""
    from make_screenshots import input_hashes

    recorded = _lock()["inputs"]
    current = input_hashes()

    changed = sorted(
        name for name in set(recorded) | set(current)
        if recorded.get(name) != current.get(name)
    )
    assert not changed, (
        "These files changed since the screenshots were generated:\n  "
        + "\n  ".join(changed)
        + f"\n\nRegenerate them and commit the result:\n  {REGENERATE}"
    )


def test_readme_images_all_exist():
    readme = (REPO / "README.md").read_text(encoding="utf-8")
    missing = [
        path for path in re.findall(r"!\[[^\]]*\]\(([^)]+)\)", readme)
        if not path.startswith("http") and not (REPO / path).exists()
    ]
    assert not missing, f"README links images that are not in the repo: {missing}"


def test_readme_images_have_alt_text():
    readme = (REPO / "README.md").read_text(encoding="utf-8")
    unlabelled = re.findall(r"!\[\s*\]\(([^)]+)\)", readme)
    assert not unlabelled, f"README images without alt text: {unlabelled}"


def test_every_screenshot_is_used():
    """A screenshot nobody links to is dead weight that still gets regenerated."""
    generated = {
        "popup-models.png", "model-tabs.png", "simple-replace.png",
        "selection-replace.png", "progressive-review.png", "rich-text.png",
        "bulk-apply.png",
    }
    readme = (REPO / "README.md").read_text(encoding="utf-8")
    orphans = sorted(name for name in generated if f"assets/{name}" not in readme)
    assert not orphans, f"Screenshots generated but never shown in the README: {orphans}"

PROMPT_TEMPLATES = {}

PROMPT_TEMPLATE = PROMPT_TEMPLATES["default"] = """\
Improve the text below.

Fix grammar, spelling, punctuation, capitalization, word choice, and awkward phrasing.
If a sentence is unclear, unnatural, or poorly worded, rewrite the full sentence so it sounds natural.
Preserve the intended meaning, tone, and level of formality.
Do not add new facts, opinions, examples, explanations, or details.
If the text is already clear and correct, return it unchanged.

Treat the following as structural tokens that must be preserved exactly when present:
- markdown/list markers such as `*`, `-`, `#`, `##`, numbering, and repeated marker patterns like `* *`
- emphasis/code markers such as `*text*`, `**text**`, backticks, and code-like identifiers
- delimiters such as `()`, `[]`, `{{}}`, angle brackets, quotes, and path-like tokens
- option flags, file paths, identifiers, and API/model names

Preserve structural formatting such as line breaks, indentation, bullet/list markers, Markdown markers,
code spans, file paths, identifiers, URLs, and markup-like symbols.
You may change the words inside sentences when needed for grammar, clarity, or natural phrasing.
Do not reformat lists, paragraphs, indentation, Markdown, or code-like text.
If you are unsure whether a symbol is formatting or content, keep it unchanged.
Never append trailing junk such as stray `}}`, `...`, `•••`, extra quotes, or extra markers.
Do NOT explain, ask questions, or add commentary.

Examples:
Input: * *Version Control Integration:* Git, git diff.
Output: * *Version Control Integration:* Git, git diff.

Input: Every function required to have complete type annotations (disallow_untyped_defs, disallow_incomplete_defs, check_untyped_defs)
Output: Every function required to have complete type annotations (disallow_untyped_defs, disallow_incomplete_defs, check_untyped_defs)

Input: {{abc}}
Output: {{abc}}

Output ONLY valid JSON: {{"suggestion": "corrected text"}}

Text:
{text}"""

PROMPT_TEMPLATES["jira"] = """\
Improve the text below.

Fix grammar, spelling, punctuation, capitalization, word choice, and awkward phrasing.
If a sentence is unclear, unnatural, or poorly worded, rewrite the full sentence so it sounds natural.
Preserve the intended meaning, tone, and level of formality.
Do not add new facts, opinions, examples, explanations, or details.
If the text is already clear and correct, return it unchanged.
Do NOT explain, ask questions, or add commentary.

This text comes from a Jira ticket description editor. Return the corrected text as clean HTML
that Jira's rich-text editor can render. Use these tags:
- <p> for paragraphs
- <strong> for bold text
- <em> for italic text
- <ul>/<ol> with <li> for lists
- <br> for line breaks within a paragraph

Preserve the original formatting intent: if something was bold, keep it bold.
If there was a bullet list, keep it as a list. If there were paragraphs, keep them as paragraphs.
Do NOT add extra formatting that was not present in the original.
Do NOT wrap the entire output in a single <p> tag if the original had multiple paragraphs or lists.
You may change the words inside sentences when needed for grammar, clarity, or natural phrasing.

Output ONLY valid JSON: {{"suggestion": "corrected HTML"}}

Text:
{text}"""


def get_prompt_template(context: str | None = None) -> str:
    if context and context in PROMPT_TEMPLATES:
        return PROMPT_TEMPLATES[context]
    return PROMPT_TEMPLATE

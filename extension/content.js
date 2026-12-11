let currentElement = null;
let iconEl = null;
let popupEl = null;
let toolbarEl = null;
let contentEl = null;
let pendingRequestId = 0;
let popupTarget = null;
// Targets are {backend, model}: model names the Ollama model for backend
// "local" and is null for "codex".
let lastTarget = null;
let activeTarget = null;

// Batch/review state (Step 6)
let reviewItems = [];
let currentReviewIndex = 0;
let mergedBatchSuggestion = null;
let selectionSnapshot = null;
let activeRequestMode = null; // "whole" | "batch" | "progressive"

// Selection-only mode
let selectionRange = null; // { start, end } offsets when working on selected text
let textBaseOffset = 0; // offset within full field where segmented text starts (selection + trim)

// Progressive long-text state (Step 7)
let reviewBlocks = [];
let currentBlockIndex = 0;
let longTextSessionId = 0;
let progressiveTarget = null;
let aggressiveApplyAll = false;
let isApplyingBlock = false;
let richBlockMap = null; // block map for rich CE (from extractEditableBlocks)
let richSelectionEntries = null; // per-block selection entries for rich CE selection mode
let debugLogSessionId = null;
let _debugEnabled = false;
let _enabled = true;
// Ollama models the user ticked in the popup, as [{name, label}]. Kept in sync
// from storage so buildToolbar() can stay synchronous.
let _modelTabs = [];
// Text most recently sent for improvement, so a suggestion can be diffed
// against it. The field is not modified until the user applies, so this stays
// accurate for as long as the popup is open.
let lastRequestOriginal = "";

const WHOLE_TEXT_MAX_CHARS = 300;
const WHOLE_TEXT_MAX_SENTENCES = 3;
const PROGRESSIVE_LONG_TEXT_CHARS = 300;
const PROGRESSIVE_LONG_TEXT_SENTENCES = 4;
const BLOCK_TARGET_MAX_CHARS = 200;
const BLOCK_MAX_SENTENCES = 1;
const QUEUE_DEPTH = { local: 3, codex: 4 };

function detectPageContext() {
  const host = window.location.hostname;
  if (host.endsWith(".atlassian.net")) return "jira";
  return null;
}

const MODEL_STORAGE_DEFAULTS = { enabledModels: [], cachedModels: [] };

const CONTEXT_GONE_MESSAGE = "Gramma2 was updated — reload this page to continue.";

/**
 * Reloading an unpacked extension leaves the previous content script running in
 * already-open tabs with dead chrome.* handles. Touching them throws
 * "Extension context invalidated", which surfaced as an uncaught error.
 */
function extensionContextValid() {
  try {
    return Boolean(chrome.runtime && chrome.runtime.id);
  } catch (e) {
    return false;
  }
}

function sendToBackground(message, callback) {
  if (!extensionContextValid()) {
    callback({ error: CONTEXT_GONE_MESSAGE });
    return;
  }
  try {
    chrome.runtime.sendMessage(message, (response) => {
      // Reading lastError also stops Chrome logging it as unchecked.
      const failure = chrome.runtime.lastError;
      if (failure) {
        callback({ error: failure.message || CONTEXT_GONE_MESSAGE });
        return;
      }
      callback(response);
    });
  } catch (e) {
    callback({ error: CONTEXT_GONE_MESSAGE });
  }
}

function storageGet(defaults, callback) {
  if (!extensionContextValid()) return;
  try {
    chrome.storage.local.get(defaults, (result) => {
      if (chrome.runtime.lastError) return;
      callback(result);
    });
  } catch (e) {
    // Nothing to recover: the tab needs a reload either way.
  }
}

function storageSet(values) {
  if (!extensionContextValid()) return;
  try {
    chrome.storage.local.set(values);
  } catch (e) {
    // As above.
  }
}
// Show block review as an inline word diff rather than before/after boxes.
let _diffView = true;

// Load toggles from storage at startup
storageGet(
  { debugEnabled: false, enabled: true, diffView: true, ...MODEL_STORAGE_DEFAULTS },
  (result) => {
    _debugEnabled = result.debugEnabled;
    _enabled = result.enabled;
    _diffView = result.diffView;
    setModelTabs(buildModelTabs(result.enabledModels, result.cachedModels));
  }
);

// React immediately when a toggle changes in the popup
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.debugEnabled) {
    _debugEnabled = changes.debugEnabled.newValue;
  }
  if (changes.enabled) {
    _enabled = changes.enabled.newValue;
    // When disabled, remove any visible UI without waiting for a refocus.
    if (!_enabled) {
      hideIcon();
      hidePopup();
      currentElement = null;
    }
  }
  if (changes.diffView) {
    // Without this, toggling in one tab leaves every other open tab — and any
    // page loaded before the change — rendering the old presentation.
    _diffView = changes.diffView.newValue;
  }
  if (changes.enabledModels || changes.cachedModels) {
    storageGet(MODEL_STORAGE_DEFAULTS, (result) => {
      setModelTabs(buildModelTabs(result.enabledModels, result.cachedModels));
    });
  }
});

function setModelTabs(tabs) {
  _modelTabs = tabs;
  // The initial storage read is async, so the popup can already be open with a
  // toolbar built from an empty list. Rebuild it rather than leaving the user
  // with Codex only until the next open.
  if (popupEl && popupEl.style.display !== "none") {
    buildToolbar();
    updateToolbarActive();
  }
}

function buildModelTabs(enabledModels, cachedModels) {
  const labels = new Map(cachedModels.map((m) => [m.name, m.label]));
  // A model can be enabled but absent from the cached list (server never
  // reached, or removed from Ollama) — fall back to its full name as label.
  return enabledModels.map((name) => ({ name, label: labels.get(name) || name }));
}

// ---------------------------------------------------------------------------
// Utility functions
// ---------------------------------------------------------------------------

function isDebugLoggingEnabled() {
  return _debugEnabled;
}

function createDebugSessionId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `gramma2-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function ensureDebugSessionId() {
  if (!debugLogSessionId) {
    debugLogSessionId = createDebugSessionId();
  }
  return debugLogSessionId;
}

function createDebugRequestId() {
  return createDebugSessionId();
}

function clipDebugText(text, maxLen = 400) {
  if (typeof text !== "string") return text;
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}...[+${text.length - maxLen} chars]`;
}

function describeDebugNode(node) {
  if (!node) return null;
  if (node.nodeType === Node.TEXT_NODE) {
    return {
      type: "text",
      parentTag: node.parentElement?.tagName?.toLowerCase() || null,
      text: clipDebugText(node.textContent || "", 120),
    };
  }
  if (node.nodeType === Node.ELEMENT_NODE) {
    return {
      type: "element",
      tag: node.tagName.toLowerCase(),
      text: clipDebugText(node.textContent || "", 120),
    };
  }
  return { type: `node-${node.nodeType}` };
}

function getDebugEditorSnapshot(el) {
  if (!el) return null;
  const snapshot = {
    surfaceKind: getEditableSurfaceKind(el),
    text: getTextFromElement(el),
  };
  if (el.isContentEditable) {
    snapshot.html = el.innerHTML;
  }
  return snapshot;
}

function getDebugBlockSnapshot(block) {
  if (!block || !block.element) return null;
  const tag = block.element.tagName.toLowerCase();
  const snapshot = {
    blockIndex: block.blockIndex,
    tag,
    text: block.text,
    html: block.element.innerHTML,
  };
  if (tag === "li") {
    const parent = block.element.parentElement;
    if (parent) {
      snapshot.siblings = Array.from(parent.children)
        .filter((child) => child.tagName?.toLowerCase() === "li")
        .map((child, index) => ({
          index,
          text: child.textContent,
          html: child.innerHTML,
        }));
    }
  }
  return snapshot;
}

function debugLog(event, payload) {
  if (!isDebugLoggingEnabled()) return;
  sendToBackground({
    action: "debug-log",
    session_id: ensureDebugSessionId(),
    event,
    payload,
    timestamp: new Date().toISOString(),
  }, () => {
    // Debug logging must never break editing flows.
  });
}

function isEditableTextElement(el) {
  if (!el) return false;
  const tag = el.tagName?.toLowerCase();
  if (tag === "textarea") return true;
  if (tag === "input") {
    const type = (el.type || "text").toLowerCase();
    return ["text", "search", "email", "url", "tel", ""].includes(type);
  }
  if (el.isContentEditable) return true;
  return false;
}

function getEditableSurfaceKind(el) {
  if (!el) return "unknown";
  const tag = el.tagName?.toLowerCase();
  if (tag === "input") return "input";
  if (tag === "textarea") return "textarea";
  if (el.contentEditable === "plaintext-only") return "plaintext-contenteditable";
  if (el.isContentEditable) return "rich-contenteditable";
  return "unknown";
}

function isPlainTextSurface(el) {
  const kind = getEditableSurfaceKind(el);
  return kind === "input" || kind === "textarea" || kind === "plaintext-contenteditable";
}

function isRichContentEditable(el) {
  return el && el.isContentEditable && !isPlainTextSurface(el);
}

// ---------------------------------------------------------------------------
// Block-aware rich text helpers
// ---------------------------------------------------------------------------

const BLOCK_TAGS = new Set([
  "p", "div", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6",
  "pre", "tr", "dt", "dd", "figcaption", "summary",
]);

const CONTAINER_TAGS = new Set([
  "ul", "ol", "table", "tbody", "thead", "tfoot", "dl", "details",
  "section", "article", "header", "footer", "nav", "aside",
]);

function extractEditableBlocks(el) {
  const blocks = [];

  function buildTextSpans(blockEl) {
    const spans = [];
    let offset = 0;
    const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const len = node.textContent.length;
      if (len > 0) {
        spans.push({ node, start: offset, end: offset + len });
        offset += len;
      }
    }
    return spans;
  }

  function textFromSpans(spans) {
    return spans.map(s => s.node.textContent).join("");
  }

  function walkChildren(parent) {
    for (const child of parent.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) continue;
      if (child.nodeType !== Node.ELEMENT_NODE) continue;

      const tag = child.tagName.toLowerCase();

      if (CONTAINER_TAGS.has(tag)) {
        walkChildren(child);
        continue;
      }

      if (BLOCK_TAGS.has(tag)) {
        const spans = buildTextSpans(child);
        const text = textFromSpans(spans);
        if (text.trim().length > 0) {
          blocks.push({
            element: child,
            text,
            textSpans: spans,
            blockIndex: blocks.length,
          });
        }
        continue;
      }

      // Inline element — skip, its text belongs to the parent block
    }
  }

  walkChildren(el);

  // Fallback: if no block children found, treat the root as one block
  if (blocks.length === 0) {
    const spans = buildTextSpans(el);
    const text = textFromSpans(spans);
    if (text.trim().length > 0) {
      blocks.push({
        element: el,
        text,
        textSpans: spans,
        blockIndex: 0,
      });
    }
  }

  return blocks;
}

function createRangeFromBlockSpans(block, startOffset, endOffset) {
  const range = document.createRange();
  let startNode = null, startOff = 0, endNode = null, endOff = 0;

  for (const span of block.textSpans) {
    if (!startNode && span.end > startOffset) {
      startNode = span.node;
      startOff = startOffset - span.start;
    }
    if (!endNode && span.end >= endOffset) {
      endNode = span.node;
      endOff = endOffset - span.start;
      break;
    }
  }

  if (!startNode && block.textSpans.length > 0 && startOffset === block.text.length) {
    const last = block.textSpans[block.textSpans.length - 1];
    startNode = last.node;
    startOff = last.node.textContent.length;
  }
  if (!endNode && block.textSpans.length > 0 && endOffset === block.text.length) {
    const last = block.textSpans[block.textSpans.length - 1];
    endNode = last.node;
    endOff = last.node.textContent.length;
  }

  if (!startNode || !endNode) return null;
  range.setStart(startNode, startOff);
  range.setEnd(endNode, endOff);
  return range;
}

function normalizeReplacement(original, replacement) {
  const incoming = replacement;

  // Single-block replacements must not introduce trailing hard line breaks.
  // In list items and paragraphs, execCommand('insertText') may interpret them
  // like Enter and split the block.
  if (!/[\r\n]$/.test(original)) {
    replacement = replacement.replace(/[\r\n]+$/, "");
  }

  // Restore leading whitespace that the LLM may have stripped
  const origLeading = original.match(/^(\s*)/)[1];
  const replLeading = replacement.match(/^(\s*)/)[1];
  if (origLeading && !replLeading) {
    replacement = origLeading + replacement;
  } else if (origLeading.length > replLeading.length) {
    replacement = origLeading + replacement.trimStart();
  }

  // Restore bullet markers (*, -, •) from the original
  const bulletMatch = original.match(/^(\s*[*\-•]\s*)/);
  const replBulletMatch = replacement.match(/^(\s*[*\-•]\s*)/);
  if (bulletMatch && !replBulletMatch) {
    replacement = bulletMatch[1] + replacement.trimStart();
  }

  // Restore numbered list prefixes from the original
  const numMatch = original.match(/^(\s*\d+\.\s+)/);
  const replNumMatch = replacement.match(/^(\s*\d+\.\s+)/);
  if (numMatch && !replNumMatch) {
    replacement = numMatch[1] + replacement.trimStart();
  }

  if (replacement !== incoming) {
    debugLog("replacement_normalized", {
      original,
      incoming,
      normalized: replacement,
    });
  }

  return replacement;
}

function computeMinimalEdit(original, replacement) {
  // Find common prefix
  let prefixLen = 0;
  const minLen = Math.min(original.length, replacement.length);
  while (prefixLen < minLen && original[prefixLen] === replacement[prefixLen]) {
    prefixLen++;
  }
  // Find common suffix (not overlapping with prefix)
  let suffixLen = 0;
  while (suffixLen < original.length - prefixLen &&
         suffixLen < replacement.length - prefixLen &&
         original[original.length - 1 - suffixLen] === replacement[replacement.length - 1 - suffixLen]) {
    suffixLen++;
  }
  return {
    start: prefixLen,
    end: original.length - suffixLen,
    text: replacement.slice(prefixLen, replacement.length - suffixLen),
  };
}

// Words (with internal apostrophes), whitespace runs, and single punctuation
// marks are separate tokens, so a changed comma shows up on its own.
const DIFF_TOKEN_RE = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*|\s+|[^\s\p{L}\p{N}]/gu;

function tokenizeForDiff(text) {
  return text.match(DIFF_TOKEN_RE) || [];
}

function lcsTable(a, b) {
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i][j] = a[i] === b[j]
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  return table;
}

/**
 * Word-level diff as a list of {type: "equal"|"del"|"ins", text} runs.
 *
 * computeMinimalEdit() cannot be reused here: it returns a single contiguous
 * region, so two separate word changes in one sentence collapse into one span
 * covering everything between them.
 */
function diffTokens(original, suggestion) {
  const a = tokenizeForDiff(original);
  const b = tokenizeForDiff(suggestion);

  // Trim the common ends first — the LCS table is O(n*m), and after trimming
  // the differing middle is usually a handful of tokens.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start &&
         a[a.length - 1 - end] === b[b.length - 1 - end]) end++;

  const midA = a.slice(start, a.length - end);
  const midB = b.slice(start, b.length - end);

  const ops = [];
  const push = (type, text) => {
    if (!text) return;
    const last = ops[ops.length - 1];
    if (last && last.type === type) last.text += text;
    else ops.push({ type, text });
  };

  push("equal", a.slice(0, start).join(""));

  const table = lcsTable(midA, midB);
  let i = 0, j = 0;
  while (i < midA.length && j < midB.length) {
    if (midA[i] === midB[j]) {
      push("equal", midA[i]); i++; j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      push("del", midA[i]); i++;
    } else {
      push("ins", midB[j]); j++;
    }
  }
  push("del", midA.slice(i).join(""));
  push("ins", midB.slice(j).join(""));
  push("equal", a.slice(a.length - end).join(""));

  return ops;
}

function renderDiffHtml(original, suggestion) {
  const ops = diffTokens(original, suggestion);
  return ops.map((op, i) => {
    const text = escapeHtml(op.text);
    if (op.type === "equal") return text;
    // A replaced word is a del run immediately followed by an ins run with no
    // whitespace between them, which renders as "TheirThey're". Space the pair.
    const glued = i > 0 && ops[i - 1].type !== "equal";
    const cls = op.type === "del" ? "gramma2-diff-del" : "gramma2-diff-ins";
    return `<span class="${cls}${glued ? " gramma2-diff-gap" : ""}">${text}</span>`;
  }).join("");
}

function buildInlineFormattingMap(block) {
  const spans = [];
  function walk(node, offset) {
    if (node.nodeType === Node.TEXT_NODE) {
      return offset + node.textContent.length;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const tag = node.tagName.toLowerCase();
      const isInline = INLINE_FORMAT_TAGS.has(tag);
      const startOffset = offset;
      let current = offset;
      for (const child of node.childNodes) {
        current = walk(child, current);
      }
      if (isInline) {
        spans.push({ tag, element: node, startOffset, endOffset: current });
      }
      return current;
    }
    return offset;
  }
  let o = 0;
  for (const child of block.element.childNodes) {
    o = walk(child, o);
  }
  return spans;
}

function splitEditAtFormattingBoundaries(editStart, editEnd, editText, originalText, formattingSpans) {
  // Find formatting spans fully within the edit range whose text is unchanged
  // in the replacement. These are "islands" to preserve — we replace around them.
  function findClosestOccurrence(haystack, needle, expectedStart, minStart) {
    let bestIdx = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    let searchStart = Math.max(0, minStart);

    while (searchStart <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, searchStart);
      if (idx < 0) break;

      const distance = Math.abs(idx - expectedStart);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIdx = idx;
      }
      searchStart = idx + 1;
    }

    return bestIdx;
  }

  // Find preservable spans: formatting spans whose text appears unchanged in the replacement
  const islands = [];
  const sortedSpans = formattingSpans
    .filter((span) => span.startOffset >= editStart && span.endOffset <= editEnd)
    .sort((a, b) =>
      a.startOffset - b.startOffset ||
      (b.endOffset - b.startOffset) - (a.endOffset - a.startOffset)
    );

  let minReplStart = 0;
  let lastOrigEnd = editStart;

  for (const span of sortedSpans) {
    if (span.startOffset < lastOrigEnd) continue;
    const spanText = originalText.slice(span.startOffset, span.endOffset);
    if (!spanText) continue;

    // Match repeated text by the closest positional occurrence that does not
    // overlap an already preserved replacement island.
    const localStart = span.startOffset - editStart;
    const replIdx = findClosestOccurrence(editText, spanText, localStart, minReplStart);
    if (replIdx >= 0) {
      islands.push({
        origStart: span.startOffset,
        origEnd: span.endOffset,
        replStart: replIdx,
        replEnd: replIdx + spanText.length,
        text: spanText,
      });
      minReplStart = replIdx + spanText.length;
      lastOrigEnd = span.endOffset;
    }
  }

  if (islands.length === 0) return null;

  // Build sub-edits: replace text BETWEEN preserved islands
  const subEdits = [];
  let origCursor = editStart;
  let replCursor = 0;

  for (const island of islands) {
    // Text before this island needs replacement
    if (origCursor < island.origStart || replCursor < island.replStart) {
      const origSlice = originalText.slice(origCursor, island.origStart);
      const replSlice = editText.slice(replCursor, island.replStart);
      if (origSlice !== replSlice) {
        subEdits.push({
          start: origCursor,
          end: island.origStart,
          text: replSlice,
        });
      }
    }
    // Skip the island (don't touch it)
    origCursor = island.origEnd;
    replCursor = island.replEnd;
  }

  // Text after the last island
  if (origCursor < editEnd || replCursor < editText.length) {
    const origSlice = originalText.slice(origCursor, editEnd);
    const replSlice = editText.slice(replCursor);
    if (origSlice !== replSlice) {
      subEdits.push({
        start: origCursor,
        end: editEnd,
        text: replSlice,
      });
    }
  }

  return subEdits.length > 0 ? subEdits : null;
}

function replaceRangeInBlock(block, startOffset, endOffset, text) {
  const rootEditable = block.element.closest("[contenteditable=true]") || block.element;
  rootEditable.focus();

  // Normalize replacement to preserve structural characters
  const original = block.text.slice(startOffset, endOffset);
  text = normalizeReplacement(original, text);

  // Compute minimal edit to avoid replacing unchanged text
  const edit = computeMinimalEdit(original, text);

  // If no change, skip
  if (edit.start === edit.end && edit.text === "") return true;

  const actualStart = startOffset + edit.start;
  const actualEnd = startOffset + edit.end;

  // Try formatting-aware splitting to preserve inline tags
  const fmtSpans = buildInlineFormattingMap(block);
  const subEdits = splitEditAtFormattingBoundaries(
    actualStart, actualEnd, edit.text, block.text, fmtSpans
  );

  debugLog("block_replace_attempt", {
    mode: activeRequestMode,
    blockIndex: block.blockIndex,
    blockTag: block.element.tagName.toLowerCase(),
    requestedStart: startOffset,
    requestedEnd: endOffset,
    actualStart,
    actualEnd,
    replacement: text,
    subEditCount: subEdits ? subEdits.length : 0,
    blockBefore: getDebugBlockSnapshot(block),
  });

  if (subEdits && subEdits.length > 0) {
    // Apply sub-edits in reverse order to avoid offset drift
    const reversed = [...subEdits].sort((a, b) => b.start - a.start);
    let allOk = true;
    for (const sub of reversed) {
      rootEditable.focus();
      const range = createRangeFromBlockSpans(block, sub.start, sub.end);
      if (!range) { allOk = false; break; }
      const sameTextNode =
        range.startContainer === range.endContainer &&
        range.startContainer.nodeType === Node.TEXT_NODE;

      if (sameTextNode) {
        const node = range.startContainer;
        const originalText = node.textContent;
        node.textContent =
          originalText.slice(0, range.startOffset) +
          sub.text +
          originalText.slice(range.endOffset);
        rootEditable.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        const sel = document.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        const ok = document.execCommand('insertText', false, sub.text);
        if (!ok) { allOk = false; break; }
      }
      // Refresh spans after each sub-edit for correct offsets on next iteration
      refreshBlockSpans(block);
    }
    if (allOk) {
      debugLog("block_replace_result", {
        mode: activeRequestMode,
        blockIndex: block.blockIndex,
        blockTag: block.element.tagName.toLowerCase(),
        success: true,
        path: "sub-edits",
        blockAfter: getDebugBlockSnapshot(block),
      });
      return true;
    }
    // If sub-edit approach failed, fall through to single-edit
    refreshBlockSpans(block);
  }

  // Single-edit fallback
  const range = createRangeFromBlockSpans(block, actualStart, actualEnd);
  if (!range) {
    debugLog("block_replace_result", {
      mode: activeRequestMode,
      blockIndex: block.blockIndex,
      blockTag: block.element.tagName.toLowerCase(),
      success: false,
      path: "single-edit",
      error: "range_creation_failed",
      blockAfter: getDebugBlockSnapshot(block),
    });
    return false;
  }
  const sel = document.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  const ok = document.execCommand('insertText', false, edit.text);
  debugLog("block_replace_result", {
    mode: activeRequestMode,
    blockIndex: block.blockIndex,
    blockTag: block.element.tagName.toLowerCase(),
    success: ok,
    path: "single-edit",
    blockAfter: getDebugBlockSnapshot(block),
  });
  return ok;
}

function refreshBlockSpans(block) {
  const spans = [];
  let offset = 0;
  const walker = document.createTreeWalker(block.element, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const len = node.textContent.length;
    if (len > 0) {
      spans.push({ node, start: offset, end: offset + len });
      offset += len;
    }
  }
  block.textSpans = spans;
  block.text = spans.map(s => s.node.textContent).join("");
}

function domPointToBlockOffset(block, container, offset) {
  // Map a DOM boundary point (container, offset) to a local character offset
  // within the block's textSpans model.
  let charOffset = 0;
  for (const span of block.textSpans) {
    if (span.node === container) {
      return charOffset + Math.min(offset, span.node.textContent.length);
    }
    // If container is an element and offset points past this text node
    if (container.nodeType === Node.ELEMENT_NODE && container.contains(span.node)) {
      // Check if this text node comes before or after the offset child
      const children = Array.from(container.childNodes);
      const childAtOffset = children[offset];
      if (childAtOffset && span.node === childAtOffset) {
        return charOffset;
      }
      // If the text node is before the offset child, it's included
      let idx = 0;
      for (const child of children) {
        if (idx >= offset) break;
        if (child === span.node || child.contains(span.node)) {
          charOffset += span.node.textContent.length;
          break;
        }
        idx++;
      }
      continue;
    }
    charOffset += span.node.textContent.length;
  }
  // If we couldn't find the exact node, return the end of the block
  return charOffset;
}

function getRichSelectionEntries(el, blockMap) {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !el.contains(sel.anchorNode)) return null;

  const selRange = sel.getRangeAt(0);
  const results = [];

  for (const block of blockMap) {
    if (!selRange.intersectsNode(block.element)) continue;

    // Compute intersection of selection with this block
    const blockRange = document.createRange();
    blockRange.selectNodeContents(block.element);

    // Clamp start: use whichever is later (selection start or block start)
    let localStart = 0;
    if (selRange.compareBoundaryPoints(Range.START_TO_START, blockRange) > 0) {
      // Selection starts inside (or after) this block — map to local offset
      localStart = domPointToBlockOffset(block, selRange.startContainer, selRange.startOffset);
    }

    // Clamp end: use whichever is earlier (selection end or block end)
    let localEnd = block.text.length;
    if (selRange.compareBoundaryPoints(Range.END_TO_END, blockRange) < 0) {
      // Selection ends inside this block — map to local offset
      localEnd = domPointToBlockOffset(block, selRange.endContainer, selRange.endOffset);
    }

    if (localEnd <= localStart) continue;
    const text = block.text.slice(localStart, localEnd);
    if (!text.trim()) continue;

    results.push({
      block,
      text,
      localStart,
      localEnd,
    });
  }

  if (results.length > 0) {
    debugLog("rich_selection_entries", {
      count: results.length,
      entries: results.map((entry) => ({
        blockIndex: entry.block.blockIndex,
        blockTag: entry.block.element.tagName.toLowerCase(),
        localStart: entry.localStart,
        localEnd: entry.localEnd,
        text: entry.text,
      })),
    });
  }

  return results.length > 0 ? results : null;
}

function snapshotDomStructure(el) {
  const tagCounts = {};
  const blockSequence = [];
  const listStructure = [];
  let emptyParagraphs = 0;

  function walk(node) {
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = node.tagName.toLowerCase();
    tagCounts[tag] = (tagCounts[tag] || 0) + 1;

    if (BLOCK_TAGS.has(tag)) {
      blockSequence.push(tag);
    }
    if (tag === "p" && (!node.textContent || !node.textContent.trim())) {
      emptyParagraphs++;
    }
    if (tag === "ul" || tag === "ol") {
      const items = node.querySelectorAll(":scope > li");
      listStructure.push({ type: tag, itemCount: items.length });
    }
    for (const child of node.children) {
      walk(child);
    }
  }

  walk(el);
  return { tagCounts, blockSequence, listStructure, emptyParagraphs };
}

function verifyDomIntegrity(el, preSnapshot) {
  const post = snapshotDomStructure(el);
  const issues = [];

  if (post.blockSequence.length < preSnapshot.blockSequence.length) {
    issues.push(`Block elements reduced: ${preSnapshot.blockSequence.length} → ${post.blockSequence.length}`);
  }
  for (let i = 0; i < preSnapshot.listStructure.length; i++) {
    const pre = preSnapshot.listStructure[i];
    const postList = post.listStructure[i];
    if (!postList) {
      issues.push(`List ${i} (${pre.type}) destroyed`);
    } else if (postList.itemCount < pre.itemCount) {
      issues.push(`List ${i} (${pre.type}) lost items: ${pre.itemCount} → ${postList.itemCount}`);
    }
  }
  if (post.emptyParagraphs < preSnapshot.emptyParagraphs) {
    issues.push(`Empty paragraphs reduced: ${preSnapshot.emptyParagraphs} → ${post.emptyParagraphs}`);
  }
  for (const tag of ["strong", "em", "a", "code"]) {
    const preCt = preSnapshot.tagCounts[tag] || 0;
    const postCt = post.tagCounts[tag] || 0;
    if (preCt > 0 && postCt === 0) {
      issues.push(`All <${tag}> tags destroyed (was ${preCt})`);
    }
  }
  if (issues.length > 0) {
    console.warn("[gramma2] DOM integrity issues:", issues);
  }
  return { ok: issues.length === 0, issues };
}

const INLINE_FORMAT_TAGS = new Set([
  "strong", "b", "em", "i", "u", "s", "a", "code", "mark", "span", "sub", "sup",
]);

function getDeepActiveElement(root = document) {
  let active = root.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function getTextFromElement(el) {
  if (el.isContentEditable) return el.innerText;
  return el.value;
}

function getSelectedTextFromElement(el) {
  if (el.isContentEditable) {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !el.contains(sel.anchorNode)) return null;
    const text = sel.toString();
    if (!text.trim()) return null;

    // Calculate start offset within the element's text
    const fullText = el.innerText;
    const range = sel.getRangeAt(0);
    const preRange = document.createRange();
    preRange.selectNodeContents(el);
    preRange.setEnd(range.startContainer, range.startOffset);
    const start = preRange.toString().length;
    debugLog("selection_captured", {
      surfaceKind: getEditableSurfaceKind(el),
      selectedText: text,
      start,
      end: start + text.length,
      anchorNode: describeDebugNode(sel.anchorNode),
      anchorOffset: sel.anchorOffset,
      focusNode: describeDebugNode(sel.focusNode),
      focusOffset: sel.focusOffset,
      rangeStartNode: describeDebugNode(range.startContainer),
      rangeStartOffset: range.startOffset,
      rangeEndNode: describeDebugNode(range.endContainer),
      rangeEndOffset: range.endOffset,
    });
    return { text, start, end: start + text.length };
  }

  const start = el.selectionStart;
  const end = el.selectionEnd;
  if (start === end) return null;
  const text = el.value.slice(start, end);
  if (!text.trim()) return null;
  return { text, start, end };
}

function replaceSelectionInElement(el, replacement) {
  if (!selectionRange) return false;

  if (el.isContentEditable && !isPlainTextSurface(el)) {
    // Rich CE: use block-local replacement if we have rich selection entries
    if (richSelectionEntries && richSelectionEntries.length === 1) {
      const entry = richSelectionEntries[0];
      refreshBlockSpans(entry.block);
      debugLog("apply_attempt", {
        mode: "rich-selection",
        path: "block-local",
        replacement,
        localStart: entry.localStart,
        localEnd: entry.localEnd,
        blockBefore: getDebugBlockSnapshot(entry.block),
        editorBefore: getDebugEditorSnapshot(popupTarget),
      });
      const ok = replaceRangeInBlock(entry.block, entry.localStart, entry.localEnd, replacement);
      debugLog("apply_result", {
        mode: "rich-selection",
        path: "block-local",
        success: ok,
        localStart: entry.localStart,
        localEnd: entry.localEnd,
        blockAfter: getDebugBlockSnapshot(entry.block),
        editorAfter: getDebugEditorSnapshot(popupTarget),
      });
      if (ok) return true;
      console.warn("[gramma2] block-local selection apply failed, using fallback");
      return false;
    }

    // Fallback: try execCommand with whole-root offsets (legacy path)
    debugLog("apply_attempt", {
      mode: "rich-selection",
      path: "whole-root-fallback",
      replacement,
      selectionRange,
      editorBefore: getDebugEditorSnapshot(popupTarget),
    });
    const ok = replaceRangeViaExecCommand(
      el, selectionRange.start, selectionRange.end, replacement
    );
    debugLog("apply_result", {
      mode: "rich-selection",
      path: "whole-root-fallback",
      success: ok,
      selectionRange,
      editorAfter: getDebugEditorSnapshot(popupTarget),
    });
    if (ok) return true;
    console.warn("[gramma2] execCommand failed on rich CE, using fallback");
    return false;
  }

  // Plain text surfaces — safe direct replacement
  if (el.isContentEditable) {
    const sel = document.getSelection();
    if (!sel || sel.rangeCount === 0) {
      const range = createRangeFromOffsets(el, selectionRange.start, selectionRange.end);
      if (!range) return false;
      sel.removeAllRanges();
      sel.addRange(range);
    }
    document.execCommand("insertText", false, replacement);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }

  // input/textarea
  const fullText = el.value;
  el.value =
    fullText.slice(0, selectionRange.start) +
    replacement +
    fullText.slice(selectionRange.end);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

function replaceRangeViaExecCommand(el, startOffset, endOffset, text) {
  el.focus();
  const range = createRangeFromOffsets(el, startOffset, endOffset);
  if (!range) return false;
  const sel = document.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  const ok = document.execCommand('insertText', false, text);
  if (!ok) return false;
  return true;
}

function createRangeFromOffsets(el, startOffset, endOffset) {
  const range = document.createRange();
  let charCount = 0;
  let startNode = null, startOff = 0, endNode = null, endOff = 0;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const nodeLen = node.textContent.length;
    if (!startNode && charCount + nodeLen > startOffset) {
      startNode = node;
      startOff = startOffset - charCount;
    }
    if (!endNode && charCount + nodeLen >= endOffset) {
      endNode = node;
      endOff = endOffset - charCount;
      break;
    }
    charCount += nodeLen;
  }
  if (!startNode || !endNode) return null;
  range.setStart(startNode, startOff);
  range.setEnd(endNode, endOff);
  return range;
}

function setTextOnElement(el, text) {
  if (el.isContentEditable) {
    replaceAllContentEditableText(el, text);
    return;
  }
  el.value = text;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

// Replace everything in a contenteditable with plain text, keeping line breaks.
// execCommand fires no beforeinput, so editors that keep their own model
// (Slack, Quill, ProseMirror, Lexical) only see raw DOM mutations and
// reconcile multi-line text into a single line. Every one of them handles a
// multi-line paste, so offer the text as a paste first. A plain
// contenteditable ignores a synthetic paste; insertText then splits the
// lines into paragraphs natively.
function replaceAllContentEditableText(el, text) {
  el.focus();
  document.execCommand('selectAll');
  if (text.includes("\n") && pasteIntoEditor(el, text)) {
    debugLog("whole_field_applied", { via: "paste", lines: text.split("\n").length });
    return true;
  }
  // insertText preserves the undo stack
  const ok = document.execCommand('insertText', false, text);
  if (!ok) {
    el.innerText = text;
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  debugLog("whole_field_applied", { via: ok ? "insertText" : "innerText" });
  return true;
}

// Returns true when a handler on the page took the paste (preventDefault).
function pasteIntoEditor(el, text) {
  let data;
  try {
    data = new DataTransfer();
    data.setData("text/plain", text);
  } catch {
    return false;
  }
  const event = new ClipboardEvent("paste", {
    clipboardData: data,
    bubbles: true,
    cancelable: true,
  });
  el.dispatchEvent(event);
  return event.defaultPrevented;
}

function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function getSelectionRect(el) {
  if (el.isContentEditable) {
    const sel = document.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
      const range = sel.getRangeAt(0);
      const rects = range.getClientRects();
      if (rects.length > 0) return rects[rects.length - 1]; // last line of selection
    }
  } else if (el.selectionStart !== el.selectionEnd) {
    // For input/textarea, can't get selection rect easily — fall back to element rect
    return null;
  }
  return null;
}

function positionIcon(el) {
  // Guard here rather than at each call site: focusout re-shows the icon when
  // focus moves between editable elements, which bypasses the focusin check.
  if (!_enabled) return;
  // A stale content script left behind by an extension reload can do nothing
  // useful, so stop offering the icon rather than failing on click.
  if (!extensionContextValid()) {
    hideIcon();
    return;
  }
  const selRect = getSelectionRect(el);
  const elRect = el.getBoundingClientRect();
  const iconWidth = iconEl.offsetWidth || 32;
  const iconHeight = iconEl.offsetHeight || 32;

  if (selRect) {
    // For text selections, keep the icon just to the right of the selected text
    // so it does not cover the trailing characters.
    const desiredLeft = Math.min(selRect.right, elRect.right) + window.scrollX;
    const maxLeft = window.scrollX + document.documentElement.clientWidth - iconWidth - 8;
    const left = Math.min(desiredLeft, maxLeft);
    const top = selRect.bottom - iconHeight + window.scrollY;
    iconEl.style.left = Math.max(left, window.scrollX + 8) + "px";
    iconEl.style.top = top + "px";
    // Over a selection the icon sits on top of the text, so keep it faded
    // until hovered.
    iconEl.classList.add("gramma2-icon-faded");
  } else {
    iconEl.style.left = (elRect.right - iconWidth + window.scrollX) + "px";
    iconEl.style.top = (elRect.bottom - iconHeight + window.scrollY) + "px";
    iconEl.classList.remove("gramma2-icon-faded");
  }
  iconEl.style.display = "flex";
}

function hideIcon() {
  iconEl.style.display = "none";
}

function hidePopup() {
  debugLog("popup_closed", {
    activeRequestMode,
    surfaceKind: popupTarget ? getEditableSurfaceKind(popupTarget) : null,
  });
  cleanupProgressiveSession();
  restoreUserSelectionState();
  popupEl.style.display = "none";
  popupTarget = null;
  activeTarget = null;
  reviewItems = [];
  currentReviewIndex = 0;
  mergedBatchSuggestion = null;
  activeRequestMode = null;
  reviewBlocks = [];
  currentBlockIndex = 0;
  aggressiveApplyAll = false;
  selectionRange = null;
  textBaseOffset = 0;
  richSelectionEntries = null;
  debugLogSessionId = null;
}

function positionPopup() {
  // Show off-screen to measure
  popupEl.style.visibility = "hidden";
  popupEl.style.display = "block";
  const popupWidth = popupEl.offsetWidth;
  const popupHeight = popupEl.offsetHeight;
  popupEl.style.visibility = "";

  const iconRect = iconEl.getBoundingClientRect();

  // Right edge of popup aligns with right edge of icon
  let left = iconRect.right - popupWidth + window.scrollX;
  if (left < window.scrollX + 8) {
    left = window.scrollX + 8;
  }

  // Bottom of popup touches top of icon
  let top = iconRect.top - popupHeight + window.scrollY;

  // Not enough room above — flip below
  if (top < window.scrollY) {
    top = iconRect.bottom + 4 + window.scrollY;
  }

  popupEl.style.left = left + "px";
  popupEl.style.top = top + "px";
}

function sameTarget(a, b) {
  return Boolean(a) && Boolean(b) && a.backend === b.backend && a.model === b.model;
}

function tabTarget(tab) {
  return { backend: tab.dataset.backend, model: tab.dataset.model || null };
}

function targetFields(target) {
  // The model only travels with the local backend; codex carries its own.
  const fields = { backend: target.backend };
  if (target.backend === "local" && target.model) fields.model = target.model;
  return fields;
}

function updateToolbarActive() {
  toolbarEl.querySelectorAll(".gramma2-tab:not(.gramma2-tab-regen)").forEach(tab => {
    tab.classList.toggle("gramma2-tab-active", sameTarget(tabTarget(tab), activeTarget));
  });
}

function toolbarTargets() {
  // One tab per model the user ticked, then Codex. With nothing ticked this is
  // Codex only, which is the default.
  return [
    ..._modelTabs.map(m => ({ backend: "local", model: m.name, label: m.label })),
    { backend: "codex", model: null, label: "Codex" },
  ];
}

function buildToolbar() {
  const targets = toolbarTargets();
  const regenTarget = lastTarget || targets[0];
  const tabsHtml = targets.map(t => `
    <div class="gramma2-tab" data-backend="${escapeHtml(t.backend)}"${
      t.model ? ` data-model="${escapeHtml(t.model)}"` : ""
    } title="${escapeHtml(t.model || t.label)}">${escapeHtml(t.label)}</div>
  `).join("");

  // The tabs fill the toolbar, and dragging deliberately ignores mousedown on a
  // tab, so without this handle there is nothing left to grab the popup by.
  toolbarEl.innerHTML = `
    <div class="gramma2-drag-handle" title="Drag to move"></div>
    ${tabsHtml}
    <div class="gramma2-tab gramma2-tab-regen${lastTarget ? "" : " gramma2-hidden"}" data-backend="${escapeHtml(regenTarget.backend)}"${
      regenTarget.model ? ` data-model="${escapeHtml(regenTarget.model)}"` : ""
    }>&#x1F504;</div>
  `;

  toolbarEl.querySelectorAll(".gramma2-tab").forEach(tab => {
    tab.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    tab.addEventListener("click", () => {
      const target = tabTarget(tab);
      lastTarget = target;
      activeTarget = target;
      updateToolbarActive();
      handleBackendClick(target);
    });
  });
}

function showPopupWithToolbar() {
  if (!currentElement) return;
  const text = getTextFromElement(currentElement).trim();
  if (!text) return;

  if (isDebugLoggingEnabled()) {
    debugLogSessionId = createDebugSessionId();
  }
  popupTarget = currentElement;
  debugLog("popup_opened", {
    surfaceKind: getEditableSurfaceKind(currentElement),
    editor: getDebugEditorSnapshot(currentElement),
  });
  buildToolbar();
  contentEl.innerHTML = '<div class="gramma2-hint">Pick a model above</div>';
  positionPopup();
}


function showLoading() {
  contentEl.innerHTML = `
    <div class="gramma2-loading">
      <div class="gramma2-spinner"></div>
      <span>Improving...</span>
    </div>`;
}

function showError(message) {
  contentEl.innerHTML = `<div class="gramma2-error">${escapeHtml(message)}</div>`;
}

// ---------------------------------------------------------------------------
// Sentence segmentation
// ---------------------------------------------------------------------------

function isProseContent(text) {
  // Must contain at least 2 word characters and look like actual prose,
  // not markdown headers, placeholders, or structural fragments
  const words = text.match(/[a-zA-Z]{2,}/g);
  return words && words.length >= 2;
}

function estimateSentenceSegments(text) {
  if (window.Intl && Intl.Segmenter) {
    const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
    const rawSegments = [];
    for (const seg of segmenter.segment(text)) {
      rawSegments.push({ segment: seg.segment, index: seg.index });
    }

    // Merge non-prose fragments into the previous or next prose segment
    const segments = [];
    let pending = null; // accumulated non-prose prefix

    for (const seg of rawSegments) {
      const rawText = seg.segment;
      const content = rawText.trim();
      if (!content) continue;

      if (!isProseContent(content)) {
        // Non-prose: accumulate into pending buffer
        if (pending) {
          pending.rawText += rawText;
          pending.endOffset = seg.index + rawText.length;
        } else {
          pending = {
            rawText: rawText,
            startOffset: seg.index,
            endOffset: seg.index + rawText.length,
          };
        }
        continue;
      }

      // Prose segment: prepend any pending non-prose
      let finalRawText = rawText;
      let finalStart = seg.index;
      if (pending) {
        finalRawText = pending.rawText + rawText;
        finalStart = pending.startOffset;
        pending = null;
      }

      const finalContent = finalRawText.trim();
      const leadingWhitespace = finalRawText.slice(0, finalRawText.indexOf(finalContent.charAt(0)));
      const trailingWhitespace = finalRawText.slice(finalRawText.lastIndexOf(finalContent.charAt(finalContent.length - 1)) + 1);
      segments.push({
        rawText: finalRawText,
        content: finalContent,
        startOffset: finalStart,
        endOffset: seg.index + rawText.length,
        leadingWhitespace,
        trailingWhitespace,
      });
    }

    // If there's trailing non-prose, append to last segment
    if (pending && segments.length > 0) {
      const last = segments[segments.length - 1];
      last.rawText += pending.rawText;
      last.endOffset = pending.endOffset;
      last.trailingWhitespace = "";
      const trimmed = last.rawText.trim();
      last.content = trimmed;
    } else if (pending) {
      // Entire text is non-prose — treat as single segment
      const content = pending.rawText.trim();
      if (content) {
        segments.push({
          rawText: pending.rawText,
          content,
          startOffset: pending.startOffset,
          endOffset: pending.endOffset,
          leadingWhitespace: "",
          trailingWhitespace: "",
        });
      }
    }

    return segments;
  }
  // Regex fallback
  const regex = /[^.!?]*[.!?]+[\s]*/g;
  const segments = [];
  let match;
  while ((match = regex.exec(text)) !== null) {
    const rawText = match[0];
    const content = rawText.trim();
    if (!content) continue;
    const leadingWhitespace = rawText.slice(0, rawText.indexOf(content.charAt(0)));
    const trailingWhitespace = rawText.slice(rawText.lastIndexOf(content.charAt(content.length - 1)) + 1);
    segments.push({
      rawText,
      content,
      startOffset: match.index,
      endOffset: match.index + rawText.length,
      leadingWhitespace,
      trailingWhitespace,
    });
  }
  // Capture any trailing text without terminal punctuation
  const covered = segments.length > 0 ? segments[segments.length - 1].endOffset : 0;
  if (covered < text.length) {
    const rawText = text.slice(covered);
    const content = rawText.trim();
    if (content) {
      const leadingWhitespace = rawText.slice(0, rawText.indexOf(content.charAt(0)));
      const trailingWhitespace = rawText.slice(rawText.lastIndexOf(content.charAt(content.length - 1)) + 1);
      segments.push({
        rawText,
        content,
        startOffset: covered,
        endOffset: text.length,
        leadingWhitespace,
        trailingWhitespace,
      });
    }
  }
  return segments;
}

function shouldUseBatchFlow(text, segments) {
  return text.length > WHOLE_TEXT_MAX_CHARS || segments.length >= WHOLE_TEXT_MAX_SENTENCES + 1;
}

function shouldUseProgressiveLongTextFlow(text, segments) {
  return text.length >= PROGRESSIVE_LONG_TEXT_CHARS || segments.length >= PROGRESSIVE_LONG_TEXT_SENTENCES;
}

// ---------------------------------------------------------------------------
// Selection capture/restore for highlighting
// ---------------------------------------------------------------------------

function captureUserSelectionState() {
  if (!popupTarget) return;
  const el = popupTarget;
  if (el.isContentEditable) {
    const sel = document.getSelection();
    if (sel && sel.rangeCount > 0) {
      selectionSnapshot = { type: "contenteditable", range: sel.getRangeAt(0).cloneRange() };
    }
  } else {
    selectionSnapshot = {
      type: "input",
      start: el.selectionStart,
      end: el.selectionEnd,
      scrollTop: el.scrollTop,
    };
  }
}

function restoreUserSelectionState() {
  if (!selectionSnapshot || !popupTarget) return;
  const el = popupTarget;
  try {
    if (selectionSnapshot.type === "input" && !el.isContentEditable) {
      el.setSelectionRange(selectionSnapshot.start, selectionSnapshot.end);
      el.scrollTop = selectionSnapshot.scrollTop;
    } else if (selectionSnapshot.type === "contenteditable" && el.isContentEditable) {
      const sel = document.getSelection();
      sel.removeAllRanges();
      sel.addRange(selectionSnapshot.range);
    }
  } catch (_) {
    // Ignore if element state changed
  }
  selectionSnapshot = null;
}

function highlightReviewItem(item) {
  if (!popupTarget) return;
  const el = popupTarget;
  const absStart = item.startOffset + textBaseOffset;
  const absEnd = item.endOffset + textBaseOffset;
  try {
    if (el.isContentEditable) {
      const sel = document.getSelection();
      const range = document.createRange();
      let charCount = 0;
      let startNode = null, startOff = 0, endNode = null, endOff = 0;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const nodeLen = node.textContent.length;
        if (!startNode && charCount + nodeLen > absStart) {
          startNode = node;
          startOff = absStart - charCount;
        }
        if (!endNode && charCount + nodeLen >= absEnd) {
          endNode = node;
          endOff = absEnd - charCount;
          break;
        }
        charCount += nodeLen;
      }
      if (startNode && endNode) {
        range.setStart(startNode, startOff);
        range.setEnd(endNode, endOff);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } else {
      el.setSelectionRange(absStart, absEnd);
    }
  } catch (_) {
    // Best-effort highlighting
  }
}

// ---------------------------------------------------------------------------
// Routing: whole-text vs batch vs progressive
// ---------------------------------------------------------------------------

function isSentenceBySentence(target) {
  // Was configurable per backend in the popup; the toggles were removed and
  // these are the defaults they shipped with.
  return target.backend !== "codex";
}

function handleBackendClick(target) {
  if (!popupTarget) return;

  // Clean up any existing progressive session before starting new flow
  if (activeRequestMode === "progressive") {
    cleanupProgressiveSession();
  }

  _handleBackendClickInner(target, isSentenceBySentence(target));
}

function _handleBackendClickInner(target, sentenceBySentence) {
  richBlockMap = null;

  // Check for text selection
  const selected = getSelectedTextFromElement(popupTarget);
  if (selected) {
    richSelectionEntries = null;

    // Rich CE with selection: use block-local extraction via textSpans
    if (isRichContentEditable(popupTarget)) {
      richBlockMap = extractEditableBlocks(popupTarget);
      debugLog("blocks_extracted", {
        mode: "rich-selection",
        count: richBlockMap.length,
        blocks: richBlockMap.map((block) => ({
          blockIndex: block.blockIndex,
          tag: block.element.tagName.toLowerCase(),
          text: clipDebugText(block.text, 240),
        })),
      });
      if (richBlockMap.length > 0) {
        const entries = getRichSelectionEntries(popupTarget, richBlockMap);
        if (entries && entries.length > 0) {
          richSelectionEntries = entries;
          selectionRange = { start: 0, end: 0 }; // placeholder — offsets are per-entry
          textBaseOffset = 0;

          if (!sentenceBySentence) {
            generateWithBackendRichSelection(target, entries);
            return;
          }

          // Build segments from the selected text of each entry
          const allSegments = [];
          for (const entry of entries) {
            const localSegments = estimateSentenceSegments(entry.text);
            for (const seg of localSegments) {
              // Adjust offsets to be relative to the block, not the selected substring
              seg.startOffset += entry.localStart;
              seg.endOffset += entry.localStart;
              seg._domBlock = entry.block;
              allSegments.push(seg);
            }
          }

          const totalText = entries.map(e => e.text).join("\n");
          debugLog("selection_mode_resolved", {
            mode: "rich-selection",
            entryCount: entries.length,
            segmentCount: allSegments.length,
            totalText,
          });

          if (shouldUseProgressiveLongTextFlow(totalText, allSegments)) {
            startProgressiveReview(target, allSegments);
          } else if (shouldUseBatchFlow(totalText, allSegments)) {
            generateBatchWithBackend(target, allSegments);
          } else {
            // Single-suggestion mode: send only the selected text
            generateWithBackendRichSelection(target, entries);
          }
          return;
        }
      }
    }

    // Plain text selection (input/textarea/plaintext CE)
    richSelectionEntries = null;
    selectionRange = { start: selected.start, end: selected.end };
    const text = selected.text.trim();
    const leadingTrimmed = selected.text.length - selected.text.trimStart().length;
    textBaseOffset = selected.start + leadingTrimmed;
    debugLog("selection_mode_resolved", {
      mode: "plain-selection",
      text,
      start: selected.start,
      end: selected.end,
    });

    if (!sentenceBySentence) {
      generateWithBackend(target);
      return;
    }

    const segments = estimateSentenceSegments(text);
    if (shouldUseProgressiveLongTextFlow(text, segments)) {
      startProgressiveReview(target, segments);
    } else if (shouldUseBatchFlow(text, segments)) {
      generateBatchWithBackend(target, segments);
    } else {
      generateWithBackend(target);
    }
    return;
  }

  selectionRange = null;

  // Rich contenteditable: use block-local segmentation
  if (isRichContentEditable(popupTarget)) {
    richBlockMap = extractEditableBlocks(popupTarget);
    if (richBlockMap.length > 0) {
      textBaseOffset = 0;

      if (!sentenceBySentence) {
        generateWithBackend(target);
        return;
      }

      const allSegments = [];
      for (const block of richBlockMap) {
        const localSegments = estimateSentenceSegments(block.text);
        for (const seg of localSegments) {
          seg._domBlock = block; // attach domBlock reference to each segment
          allSegments.push(seg);
        }
      }
      const totalText = richBlockMap.map(b => b.text).join("\n");
      if (!totalText.trim()) return;

      if (shouldUseProgressiveLongTextFlow(totalText, allSegments)) {
        startProgressiveReview(target, allSegments);
      } else if (shouldUseBatchFlow(totalText, allSegments)) {
        generateBatchWithBackend(target, allSegments);
      } else {
        generateWithBackend(target);
      }
      return;
    }
  }

  const fullRawText = getTextFromElement(popupTarget);
  const leadingTrimmed = fullRawText.length - fullRawText.trimStart().length;
  textBaseOffset = leadingTrimmed;
  const text = fullRawText.trim();
  if (!text) return;

  if (!sentenceBySentence) {
    generateWithBackend(target);
    return;
  }

  const segments = estimateSentenceSegments(text);
  if (shouldUseProgressiveLongTextFlow(text, segments)) {
    startProgressiveReview(target, segments);
  } else if (shouldUseBatchFlow(text, segments)) {
    generateBatchWithBackend(target, segments);
  } else {
    generateWithBackend(target);
  }
}

// ---------------------------------------------------------------------------
// Existing whole-text flow
// ---------------------------------------------------------------------------

function generateWithBackend(target) {
  if (!popupTarget) return;

  // Safety: rich selections must not use whole-root slicing
  if (richSelectionEntries && richSelectionEntries.length > 0) {
    generateWithBackendRichSelection(target, richSelectionEntries);
    return;
  }

  const text = selectionRange
    ? getTextFromElement(popupTarget).slice(selectionRange.start, selectionRange.end).trim()
    : getTextFromElement(popupTarget).trim();
  if (!text) return;
  debugLog("backend_request", {
    mode: selectionRange ? "selection" : "whole",
    ...targetFields(target),
    text,
  });

  lastRequestOriginal = text;
  activeRequestMode = "whole";
  const requestId = ++pendingRequestId;
  const debugRequestId = createDebugRequestId();
  showLoading();

  const msg = {
    action: "improve",
    text: text,
    ...targetFields(target),
    debug_session_id: ensureDebugSessionId(),
    debug_request_id: debugRequestId,
  };
  if (target.backend === "codex") {
    const ctx = detectPageContext();
    if (ctx) msg.context = ctx;
  }

  sendToBackground(msg, (response) => {
    if (requestId !== pendingRequestId) return;
    debugLog("backend_response", {
      mode: selectionRange ? "selection" : "whole",
      ...targetFields(target),
      requestId: debugRequestId,
      response: response?.suggestions || null,
      format: response?.format || null,
      error: response?.error || null,
    });
    if (response && response.suggestions) {
      showSuggestions(response.suggestions, response.format);
    } else {
      showError(response?.error || "Failed to get suggestions");
    }
  });
}

function generateWithBackendRichSelection(target, entries) {
  if (!popupTarget || entries.length === 0) return;

  // For rich CE selection, send only the selected text (from the first entry)
  const text = entries.map(e => e.text).join(" ").trim();
  if (!text) return;
  debugLog("backend_request", {
    mode: "rich-selection",
    ...targetFields(target),
    text,
    entries: entries.map((entry) => ({
      blockIndex: entry.block.blockIndex,
      blockTag: entry.block.element.tagName.toLowerCase(),
      localStart: entry.localStart,
      localEnd: entry.localEnd,
      text: entry.text,
    })),
  });

  lastRequestOriginal = text;
  activeRequestMode = "whole";
  const requestId = ++pendingRequestId;
  const debugRequestId = createDebugRequestId();
  showLoading();

  const msg = {
    action: "improve",
    text: text,
    ...targetFields(target),
    debug_session_id: ensureDebugSessionId(),
    debug_request_id: debugRequestId,
  };
  if (target.backend === "codex") {
    const ctx = detectPageContext();
    if (ctx) msg.context = ctx;
  }

  sendToBackground(msg, (response) => {
    if (requestId !== pendingRequestId) return;
    debugLog("backend_response", {
      mode: "rich-selection",
      ...targetFields(target),
      requestId: debugRequestId,
      response: response?.suggestions || null,
      format: response?.format || null,
      error: response?.error || null,
    });
    if (response && response.suggestions) {
      showRichSelectionSuggestions(response.suggestions, entries, response.format);
    } else {
      showError(response?.error || "Failed to get suggestions");
    }
  });
}

function showRichSelectionSuggestions(suggestions, entries, format) {
  const isHtml = format === "html";
  debugLog("suggestions_rendered", {
    mode: "rich-selection",
    suggestions,
    entryCount: entries.length,
    format,
  });

  contentEl.innerHTML = suggestions.map((s, i) => {
    if (isHtml) {
      return `<div class="gramma2-suggestion gramma2-suggestion-html" data-index="${i}">${s}</div>`;
    }
    return `<div class="gramma2-suggestion" data-index="${i}" data-suggestion="${escapeHtml(s)}">
       ${renderSuggestionBody(lastRequestOriginal, s)}
     </div>`;
  }).join("");

  contentEl.querySelectorAll(".gramma2-suggestion").forEach((el, i) => {
    el.addEventListener("mousedown", (e) => e.preventDefault());
    el.addEventListener("click", () => {
      if (!popupTarget) return;

      // HTML format: insert directly as rich content
      if (isHtml) {
        applyHtmlToContentEditable(popupTarget, suggestions[i]);
        hidePopup();
        return;
      }

      // Apply replacement to each entry's block using block-local replacement
      if (entries.length === 1) {
        const entry = entries[0];
        refreshBlockSpans(entry.block);
        debugLog("apply_attempt", {
          mode: "rich-selection",
          source: "showRichSelectionSuggestions",
          path: "block-local",
          replacement: suggestions[i],
          localStart: entry.localStart,
          localEnd: entry.localEnd,
          blockBefore: getDebugBlockSnapshot(entry.block),
          editorBefore: getDebugEditorSnapshot(popupTarget),
        });
        const ok = replaceRangeInBlock(entry.block, entry.localStart, entry.localEnd, suggestions[i]);
        debugLog("apply_result", {
          mode: "rich-selection",
          source: "showRichSelectionSuggestions",
          path: "block-local",
          success: ok,
          localStart: entry.localStart,
          localEnd: entry.localEnd,
          blockAfter: getDebugBlockSnapshot(entry.block),
          editorAfter: getDebugEditorSnapshot(popupTarget),
        });
        if (ok) {
          hidePopup();
          return;
        }
        showRichTextFallback(suggestions[i]);
        return;
      }

      debugLog("apply_result", {
        mode: "rich-selection",
        source: "showRichSelectionSuggestions",
        path: "whole-root-fallback",
        success: false,
        error: "disabled_for_rich_selection",
        selectionRange,
        editorAfter: getDebugEditorSnapshot(popupTarget),
      });
      showRichTextFallback(suggestions[i]);
    });
  });
}

function applyHtmlToContentEditable(el, html) {
  el.focus();
  document.execCommand("selectAll");
  // Use insertHTML to preserve rich formatting from the LLM
  const ok = document.execCommand("insertHTML", false, html);
  if (!ok) {
    // Fallback: set innerHTML directly
    el.innerHTML = html;
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

function renderSuggestionBody(original, suggestion) {
  if (_diffView && original && original.trim() !== suggestion.trim()) {
    return renderDiffHtml(original, suggestion);
  }
  return escapeHtml(suggestion);
}

function showSuggestions(suggestions, format) {
  const isRich = popupTarget && !isPlainTextSurface(popupTarget);
  const isSelection = !!selectionRange;
  const isHtml = format === "html";

  debugLog("suggestions_rendered", {
    mode: isSelection ? "selection" : "whole",
    suggestions,
    isRich,
    format,
  });

  contentEl.innerHTML = suggestions.map((s, i) => {
    // For HTML format, render a preview of the formatted content
    if (isHtml) {
      return `<div class="gramma2-suggestion gramma2-suggestion-html" data-index="${i}">${s}</div>`;
    }
    return `<div class="gramma2-suggestion" data-index="${i}" data-suggestion="${escapeHtml(s)}">
       ${renderSuggestionBody(lastRequestOriginal, s)}
     </div>`;
  }).join("");

  contentEl.querySelectorAll(".gramma2-suggestion").forEach((el, i) => {
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
    });
    el.addEventListener("click", () => {
      if (!popupTarget) return;

      // HTML format from Codex: insert directly as rich content
      if (isHtml && isRich) {
        applyHtmlToContentEditable(popupTarget, suggestions[i]);
        hidePopup();
        return;
      }

      if (isSelection) {
        const applied = replaceSelectionInElement(popupTarget, suggestions[i]);
        if (!applied) {
          showRichTextFallback(suggestions[i]);
          return;
        }
      } else if (isRich) {
        // Whole-field on rich contenteditable — show explicit options
        showRichTextFallback(suggestions[i]);
        return;
      } else {
        setTextOnElement(popupTarget, suggestions[i]);
      }
      hidePopup();
    });
  });

  // For whole-field rich contenteditable without HTML format, add a warning label
  if (isRich && !isSelection && !isHtml) {
    const warning = document.createElement("div");
    warning.className = "gramma2-rich-warning";
    warning.textContent = "Rich text detected — click to see apply options";
    contentEl.prepend(warning);
  }
}

function canApplyPlainInRichFallback() {
  if (!popupTarget || !isRichContentEditable(popupTarget)) return true;
  return !(richSelectionEntries && richSelectionEntries.length > 1);
}

function applyPlainSuggestionInRichFallback(suggestion) {
  if (!popupTarget) return false;

  if (richSelectionEntries && richSelectionEntries.length === 1) {
    const entry = richSelectionEntries[0];
    refreshBlockSpans(entry.block);
    return replaceRangeInBlock(entry.block, entry.localStart, entry.localEnd, suggestion);
  }

  // Multi-block rich selection uses a placeholder selectionRange {0,0} — skip
  // to whole-field replacement below to avoid prepending instead of replacing.
  if (selectionRange && !(richSelectionEntries && richSelectionEntries.length > 1)) {
    const ok = replaceRangeViaExecCommand(
      popupTarget, selectionRange.start, selectionRange.end, suggestion
    );
    if (!ok) {
      // Last resort — full text replacement
      const fullText = getTextFromElement(popupTarget);
      const newText =
        fullText.slice(0, selectionRange.start) +
        suggestion +
        fullText.slice(selectionRange.end);
      popupTarget.innerText = newText;
      popupTarget.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return true;
  }

  // Whole-field replacement
  return replaceAllContentEditableText(popupTarget, suggestion);
}

function showRichTextFallback(suggestion) {
  const canApplyPlain = canApplyPlainInRichFallback();
  const subtitle = canApplyPlain
    ? "Auto-apply may change formatting. Choose an option:"
    : "This selection spans multiple rich-text blocks. Applying may flatten formatting.";
  const applyLabel = canApplyPlain ? "Apply as plain text" : "Apply anyway";
  contentEl.innerHTML = `
    <div class="gramma2-rich-fallback">
      <div class="gramma2-rich-fallback-title">Rich text detected</div>
      <div class="gramma2-rich-fallback-subtitle">${escapeHtml(subtitle)}</div>
      <div class="gramma2-review-suggestion">${renderSuggestionBody(lastRequestOriginal, suggestion)}</div>
      <div class="gramma2-review-actions">
        <button class="gramma2-btn-primary gramma2-copy-suggestion">Copy to clipboard</button>
        <button class="gramma2-btn-secondary gramma2-apply-plain">${escapeHtml(applyLabel)}</button>
        <button class="gramma2-btn-secondary gramma2-cancel">Cancel</button>
      </div>
    </div>`;

  contentEl.querySelectorAll("button").forEach(btn => {
    btn.addEventListener("mousedown", (e) => e.preventDefault());
  });

  contentEl.querySelector(".gramma2-copy-suggestion").addEventListener("click", () => {
    navigator.clipboard.writeText(suggestion).then(() => {
      contentEl.querySelector(".gramma2-copy-suggestion").textContent = "Copied!";
      setTimeout(() => hidePopup(), 800);
    });
  });

  contentEl.querySelector(".gramma2-apply-plain").addEventListener("click", () => {
    if (!applyPlainSuggestionInRichFallback(suggestion)) return;
    hidePopup();
  });

  contentEl.querySelector(".gramma2-cancel").addEventListener("click", () => {
    hidePopup();
  });
}

// ---------------------------------------------------------------------------
// Batch flow (Step 6)
// ---------------------------------------------------------------------------

function generateBatchWithBackend(target, segments) {
  if (!popupTarget) return;

  activeRequestMode = "batch";
  const requestId = ++pendingRequestId;
  const debugRequestId = createDebugRequestId();
  showLoading();
  captureUserSelectionState();

  const sentences = segments.map(s => s.content);

  sendToBackground(
    {
      action: "improve-batch",
      sentences: sentences,
      ...targetFields(target),
      debug_session_id: ensureDebugSessionId(),
      debug_request_id: debugRequestId,
    },
    (response) => {
      if (requestId !== pendingRequestId) return;
      debugLog("backend_response", {
        mode: "batch",
        ...targetFields(target),
        requestId: debugRequestId,
        response: response?.results || null,
        error: response?.error || null,
      });
      if (response && response.results) {
        handleBatchResults(response.results, segments);
      } else {
        showError(response?.error || "Failed to get suggestions");
      }

    }
  );
}

function handleBatchResults(results, segments) {
  const enriched = results.map((r, i) => ({
    original: r.original,
    suggestion: r.suggestion,
    startOffset: segments[i].startOffset,
    endOffset: segments[i].endOffset,
    leadingWhitespace: segments[i].leadingWhitespace,
    trailingWhitespace: segments[i].trailingWhitespace,
    domBlock: segments[i]._domBlock || null,
    status: "pending",
  }));

  const changedItems = enriched.filter(r => r.original !== r.suggestion);

  if (changedItems.length === 0) {
    contentEl.innerHTML = '<div class="gramma2-no-changes">No changes suggested</div>';
    return;
  }

  const fullText = getTextFromElement(popupTarget);
  mergedBatchSuggestion = buildMergedText(fullText, enriched, textBaseOffset);

  if (changedItems.length <= 2) {
    if (selectionRange) {
      // In selection mode, extract just the replaced selection portion
      const selLen = selectionRange.end - selectionRange.start;
      const delta = mergedBatchSuggestion.length - fullText.length;
      const selSuggestion = mergedBatchSuggestion.slice(
        selectionRange.start, selectionRange.end + delta
      );
      showSuggestions([selSuggestion]);
    } else {
      showSuggestions([mergedBatchSuggestion]);
    }
    return;
  }

  reviewItems = changedItems;
  currentReviewIndex = 0;
  showBatchSummary(changedItems.length, mergedBatchSuggestion);
}

function buildMergedText(fullText, enrichedResults, baseOffset) {
  let result = fullText;
  for (let i = enrichedResults.length - 1; i >= 0; i--) {
    const item = enrichedResults[i];
    if (item.original === item.suggestion) continue;
    const replacement = item.leadingWhitespace + item.suggestion + item.trailingWhitespace;
    const absStart = item.startOffset + baseOffset;
    const absEnd = item.endOffset + baseOffset;
    result = result.slice(0, absStart) + replacement + result.slice(absEnd);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Summary UI (Step 6)
// ---------------------------------------------------------------------------

function showBatchSummary(changedCount, mergedText) {
  contentEl.innerHTML = `
    <div class="gramma2-summary">
      <div class="gramma2-summary-title">Found ${changedCount} suggested fixes</div>
      <div class="gramma2-summary-subtitle">Review one by one if you want more control.</div>
      <div class="gramma2-review-actions">
        <button class="gramma2-btn-primary gramma2-apply-all">Apply all</button>
        <button class="gramma2-btn-secondary gramma2-review-fixes">Review fixes</button>
      </div>
    </div>`;

  contentEl.querySelector(".gramma2-apply-all").addEventListener("mousedown", (e) => {
    e.preventDefault();
  });
  contentEl.querySelector(".gramma2-apply-all").addEventListener("click", () => {
    if (!popupTarget) return;
    setTextOnElement(popupTarget, mergedText);
    hidePopup();
  });

  contentEl.querySelector(".gramma2-review-fixes").addEventListener("mousedown", (e) => {
    e.preventDefault();
  });
  contentEl.querySelector(".gramma2-review-fixes").addEventListener("click", () => {
    startReviewFlow();
  });
}

// ---------------------------------------------------------------------------
// Review UI (Step 6 — sentence-level)
// ---------------------------------------------------------------------------

function startReviewFlow() {
  currentReviewIndex = 0;
  showCurrentReviewItem();
}

function showCurrentReviewItem() {
  while (currentReviewIndex < reviewItems.length && reviewItems[currentReviewIndex].status !== "pending") {
    currentReviewIndex++;
  }

  if (currentReviewIndex >= reviewItems.length) {
    showReviewDone();
    return;
  }

  const item = reviewItems[currentReviewIndex];
  const pendingCount = reviewItems.filter(r => r.status === "pending").length;
  const totalChanged = reviewItems.length;
  const currentNum = totalChanged - pendingCount + 1;

  contentEl.innerHTML = `
    <div class="gramma2-review-header">
      <span class="gramma2-review-count">Fix ${currentNum} of ${totalChanged}</span>
      <button class="gramma2-diff-toggle" title="Switch how changes are shown"><span class="${_diffView ? "gramma2-seg-on" : ""}">changes</span><span class="${_diffView ? "" : "gramma2-seg-on"}">before/after</span></button>
    </div>
    ${renderReviewBody(item.original, item.suggestion)}
    <div class="gramma2-review-actions">
      <button class="gramma2-btn-secondary gramma2-ignore">Ignore</button>
      <button class="gramma2-btn-primary gramma2-apply">Apply</button>
      <button class="gramma2-btn-secondary gramma2-apply-all-remaining">Apply all remaining</button>
    </div>`;

  contentEl.querySelectorAll("button").forEach(btn => {
    btn.addEventListener("mousedown", (e) => e.preventDefault());
  });

  wireDiffToggle(showCurrentReviewItem);
  contentEl.querySelector(".gramma2-apply").addEventListener("click", () => {
    applyCurrentReviewItem();
  });
  contentEl.querySelector(".gramma2-ignore").addEventListener("click", () => {
    ignoreCurrentReviewItem();
  });
  contentEl.querySelector(".gramma2-apply-all-remaining").addEventListener("click", () => {
    applyAllRemainingReviewItems();
  });

  highlightReviewItem(item);
}

function applyCurrentReviewItem() {
  const item = reviewItems[currentReviewIndex];
  const replacement = item.leadingWhitespace + item.suggestion + item.trailingWhitespace;

  // Block-local path for rich contenteditable
  if (item.domBlock) {
    refreshBlockSpans(item.domBlock);
    const ok = replaceRangeInBlock(item.domBlock, item.startOffset, item.endOffset, replacement);
    if (ok) {
      const delta = replacement.length - (item.endOffset - item.startOffset);
      item.status = "applied";
      // Only update offsets of later items in the SAME dom block
      for (let i = currentReviewIndex + 1; i < reviewItems.length; i++) {
        if (reviewItems[i].status !== "pending") continue;
        if (reviewItems[i].domBlock === item.domBlock) {
          reviewItems[i].startOffset += delta;
          reviewItems[i].endOffset += delta;
        }
      }
      currentReviewIndex++;
      showCurrentReviewItem();
      return;
    }
    // Block-local failed — skip rather than do destructive replacement
    item.status = "ignored";
    currentReviewIndex++;
    showCurrentReviewItem();
    return;
  }

  // Plain text path
  const absStart = item.startOffset + textBaseOffset;
  const absEnd = item.endOffset + textBaseOffset;

  const fullText = getTextFromElement(popupTarget);
  const newText =
    fullText.slice(0, absStart) +
    replacement +
    fullText.slice(absEnd);

  setTextOnElement(popupTarget, newText);

  const delta = replacement.length - (item.endOffset - item.startOffset);
  item.status = "applied";
  for (let i = currentReviewIndex + 1; i < reviewItems.length; i++) {
    if (reviewItems[i].status !== "pending") continue;
    reviewItems[i].startOffset += delta;
    reviewItems[i].endOffset += delta;
  }

  currentReviewIndex++;
  showCurrentReviewItem();
}

function ignoreCurrentReviewItem() {
  reviewItems[currentReviewIndex].status = "ignored";
  currentReviewIndex++;
  showCurrentReviewItem();
}

function applyAllRemainingReviewItems() {
  if (!popupTarget) return;
  const pending = reviewItems
    .map((item, i) => ({ item, i }))
    .filter(({ item }) => item.status === "pending");

  // Block-local path: group by domBlock, apply reverse within each
  const blockLocal = pending.filter(({ item }) => item.domBlock);
  const plainItems = pending.filter(({ item }) => !item.domBlock);

  if (blockLocal.length > 0) {
    const byBlock = new Map();
    for (const { item } of blockLocal) {
      if (!byBlock.has(item.domBlock)) byBlock.set(item.domBlock, []);
      byBlock.get(item.domBlock).push(item);
    }
    for (const [domBlock, group] of byBlock) {
      refreshBlockSpans(domBlock);
      const reversed = [...group].sort((a, b) => b.startOffset - a.startOffset);
      for (const item of reversed) {
        const replacement = item.leadingWhitespace + item.suggestion + item.trailingWhitespace;
        const ok = replaceRangeInBlock(item.domBlock, item.startOffset, item.endOffset, replacement);
        if (ok) {
          item.status = "applied";
          refreshBlockSpans(domBlock);
        }
      }
    }
    if (plainItems.length === 0) {
      hidePopup();
      return;
    }
  }

  // Plain text path for remaining items
  if (plainItems.length > 0) {
    const reversed = [...plainItems].reverse();
    let fullText = getTextFromElement(popupTarget);
    for (const { item } of reversed) {
      if (item.status === "applied") continue;
      const replacement = item.leadingWhitespace + item.suggestion + item.trailingWhitespace;
      const absStart = item.startOffset + textBaseOffset;
      const absEnd = item.endOffset + textBaseOffset;
      fullText = fullText.slice(0, absStart) + replacement + fullText.slice(absEnd);
      item.status = "applied";
    }
    setTextOnElement(popupTarget, fullText);
  }
  hidePopup();
}

function showReviewDone() {
  contentEl.innerHTML = '<div class="gramma2-done">All done</div>';
  setTimeout(() => {
    if (contentEl.querySelector(".gramma2-done")) {
      hidePopup();
    }
  }, 1500);
}

// ---------------------------------------------------------------------------
// Progressive long-text flow (Step 7)
// ---------------------------------------------------------------------------

function buildReviewBlocks(text, segments) {
  if (richBlockMap && richBlockMap.length > 0) {
    return buildRichReviewBlocks(segments);
  }
  return buildPlainReviewBlocks(text, segments);
}

function buildPlainReviewBlocks(text, segments) {
  const blocks = [];
  let blockSentences = [];
  let blockStart = null;
  let blockEnd = null;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];

    if (blockSentences.length === 0) {
      blockStart = seg.startOffset;
      blockEnd = seg.endOffset;
      blockSentences.push(i);
      continue;
    }

    const newLength = seg.endOffset - blockStart;
    if (newLength > BLOCK_TARGET_MAX_CHARS || blockSentences.length >= BLOCK_MAX_SENTENCES) {
      blocks.push({
        blockIndex: blocks.length,
        startOffset: blockStart,
        endOffset: blockEnd,
        originalText: text.slice(blockStart, blockEnd),
        sentenceIndexes: [...blockSentences],
        domBlock: null,
        status: "queued",
        suggestion: null,
        requestId: null,
      });
      blockStart = seg.startOffset;
      blockEnd = seg.endOffset;
      blockSentences = [i];
    } else {
      blockEnd = seg.endOffset;
      blockSentences.push(i);
    }
  }

  if (blockSentences.length > 0) {
    blocks.push({
      blockIndex: blocks.length,
      startOffset: blockStart,
      endOffset: blockEnd,
      originalText: text.slice(blockStart, blockEnd),
      sentenceIndexes: [...blockSentences],
      domBlock: null,
      status: "queued",
      suggestion: null,
      requestId: null,
    });
  }

  return blocks;
}

function buildRichReviewBlocks(allSegments) {
  const blocks = [];

  // Group segments by their domBlock
  const byBlock = new Map();
  for (let i = 0; i < allSegments.length; i++) {
    const seg = allSegments[i];
    const domBlock = seg._domBlock;
    if (!domBlock) continue;
    if (!byBlock.has(domBlock)) byBlock.set(domBlock, []);
    byBlock.get(domBlock).push({ seg, globalIdx: i });
  }

  for (const [domBlock, localSegments] of byBlock) {
    let group = [];
    let groupStart = null;
    let groupEnd = null;

    for (const { seg, globalIdx } of localSegments) {
      if (group.length === 0) {
        groupStart = seg.startOffset;
        groupEnd = seg.endOffset;
        group.push(globalIdx);
        continue;
      }

      const newLength = seg.endOffset - groupStart;
      if (newLength > BLOCK_TARGET_MAX_CHARS || group.length >= BLOCK_MAX_SENTENCES) {
        blocks.push({
          blockIndex: blocks.length,
          startOffset: groupStart,
          endOffset: groupEnd,
          originalText: domBlock.text.slice(groupStart, groupEnd),
          sentenceIndexes: [...group],
          domBlock: domBlock,
          status: "queued",
          suggestion: null,
          requestId: null,
        });
        groupStart = seg.startOffset;
        groupEnd = seg.endOffset;
        group = [globalIdx];
      } else {
        groupEnd = seg.endOffset;
        group.push(globalIdx);
      }
    }

    if (group.length > 0) {
      blocks.push({
        blockIndex: blocks.length,
        startOffset: groupStart,
        endOffset: groupEnd,
        originalText: domBlock.text.slice(groupStart, groupEnd),
        sentenceIndexes: [...group],
        domBlock: domBlock,
        status: "queued",
        suggestion: null,
        requestId: null,
      });
    }
  }

  return blocks;
}

function startProgressiveReview(target, segments) {
  cleanupProgressiveSession();

  activeRequestMode = "progressive";
  progressiveTarget = target;
  longTextSessionId++;
  aggressiveApplyAll = false;

  // Use the same text that was segmented (selection or full field, trimmed)
  const fullRaw = getTextFromElement(popupTarget);
  const text = selectionRange
    ? fullRaw.slice(selectionRange.start, selectionRange.end).trim()
    : fullRaw.trim();
  captureUserSelectionState();

  reviewBlocks = buildReviewBlocks(text, segments);
  currentBlockIndex = 0;

  // Listen for user edits to detect staleness
  popupTarget.addEventListener("input", onProgressiveTargetInput);

  showBlockList();
  scheduleMoreBlocks();
}

function onProgressiveTargetInput() {
  if (isApplyingBlock) return;
  invalidateProgressiveSession();
}

function invalidateProgressiveSession() {
  longTextSessionId++;
  reviewBlocks = [];
  currentBlockIndex = 0;
  aggressiveApplyAll = false;
  contentEl.innerHTML = '<div class="gramma2-no-changes">Text changed, refreshing suggestions</div>';
}

function cleanupProgressiveSession() {
  if (popupTarget && activeRequestMode === "progressive") {
    popupTarget.removeEventListener("input", onProgressiveTargetInput);
  }
  progressiveTarget = null;
  aggressiveApplyAll = false;
  isApplyingBlock = false;
  // Note: richBlockMap is NOT cleared here — it's set by handleBackendClick
  // and must survive into the progressive review session that follows.
}

function getQueueDepth(backend) {
  return QUEUE_DEPTH[backend] || 3;
}


function scheduleMoreBlocks() {
  if (aggressiveApplyAll) {
    for (const block of reviewBlocks) {
      if (block.status === "queued") dispatchBlock(block);
    }
    return;
  }

  const maxInFlight = getQueueDepth(progressiveTarget.backend);
  let inFlight = reviewBlocks.filter(b => b.status === "in_flight").length;

  for (const block of reviewBlocks) {
    if (inFlight >= maxInFlight) break;
    if (block.status !== "queued") continue;
    dispatchBlock(block);
    inFlight++;
  }
}

function dispatchBlock(block) {
  if (block.status !== "queued") {
    console.warn(`[gramma2] skip dispatch block ${block.blockIndex} — status is ${block.status}`);
    return;
  }
  block.status = "in_flight";
  const sessionId = longTextSessionId;
  const debugRequestId = createDebugRequestId();
  debugLog("backend_request", {
    mode: "progressive-block",
    ...targetFields(progressiveTarget),
    blockIndex: block.blockIndex,
    text: block.originalText,
    requestId: debugRequestId,
  });

  sendToBackground(
    {
      action: "improve-block",
      text: block.originalText,
      ...targetFields(progressiveTarget),
      sessionId: sessionId,
      blockIndex: block.blockIndex,
      debug_session_id: ensureDebugSessionId(),
      debug_request_id: debugRequestId,
    },
    (response) => {
      if (sessionId !== longTextSessionId) return;
      debugLog("backend_response", {
        mode: "progressive-block",
        ...targetFields(progressiveTarget),
        blockIndex: block.blockIndex,
        requestId: debugRequestId,
        response: response?.suggestion || null,
        error: response?.error || null,
      });
      if (response && response.suggestion) {
        handleReadyBlock(response.blockIndex, response.suggestion);
      } else {
        block.status = "failed";
        console.warn(`[gramma2] block ${block.blockIndex} failed`);
        showBlockList();
      }
      scheduleMoreBlocks();

    }
  );
}

function handleReadyBlock(blockIndex, suggestion) {
  const block = reviewBlocks[blockIndex];
  if (!block) return;

  // Auto-ignore unchanged blocks. Flag why: the user never saw this one, so it
  // must not be listed as though they had skipped it.
  if (block.originalText.trim() === suggestion.trim()) {
    block.status = "ignored";
    block.unchanged = true;
  } else {
    block.status = "ready";
    block.suggestion = suggestion;
  }

  if (aggressiveApplyAll) {
    const pending = reviewBlocks.filter(b => b.status === "queued" || b.status === "in_flight");
    if (pending.length === 0) {
      finishAggressiveApplyAll();
    } else {
      showAggressiveProgress();
    }
    return;
  }

  scheduleMoreBlocks();
  showBlockList();
}



function wireDiffToggle(rerender) {
  const toggle = contentEl.querySelector(".gramma2-diff-toggle");
  if (!toggle) return;
  toggle.addEventListener("click", () => {
    _diffView = !_diffView;
    storageSet({ diffView: _diffView });
    rerender();
  });
}

function renderReviewBody(original, suggestion) {
  if (_diffView) {
    // The plain texts stay reachable as attributes: the diff markup interleaves
    // them, so neither can be read back off the rendered text alone.
    return `<div class="gramma2-review-diff" data-original="${escapeHtml(original)}" data-suggestion="${escapeHtml(suggestion)}">${renderDiffHtml(original, suggestion)}</div>`;
  }
  return `<div class="gramma2-review-original">${escapeHtml(original)}</div>
    <div class="gramma2-review-suggestion">${escapeHtml(suggestion)}</div>`;
}

function renderBlockRow(block) {
  const i = block.blockIndex;
  // The model had nothing to say about this sentence. Listing it as "skipped"
  // is indistinguishable from a decision the user made, which on a second pass
  // over already-corrected text reads as leftover state.
  if (block.unchanged) return "";
  if (block.status === "applied" || block.status === "ignored") {
    const label = block.status === "applied" ? "applied" : "skipped";
    return `<div class="gramma2-block-row gramma2-block-${block.status}" data-index="${i}">
      <div class="gramma2-block-text">${escapeHtml(block.suggestion || block.originalText)}</div>
      <div class="gramma2-block-state">${label}</div>
    </div>`;
  }
  if (block.status === "failed") {
    return `<div class="gramma2-block-row gramma2-block-failed" data-index="${i}">
      <div class="gramma2-block-text">${escapeHtml(block.originalText)}</div>
      <div class="gramma2-block-actions">
        <button class="gramma2-block-retry" title="Retry">&#x21BB;</button>
        <button class="gramma2-block-ignore" title="Skip">&#x2715;</button>
      </div>
    </div>`;
  }
  if (block.status !== "ready") {
    return `<div class="gramma2-block-row gramma2-block-pending" data-index="${i}">
      <div class="gramma2-block-text">${escapeHtml(block.originalText)}</div>
      <div class="gramma2-block-state"><span class="gramma2-spinner-sm"></span></div>
    </div>`;
  }
  return `<div class="gramma2-block-row" data-index="${i}">
    <div class="gramma2-block-text" data-original="${escapeHtml(block.originalText)}" data-suggestion="${escapeHtml(block.suggestion)}">${renderReviewInline(block.originalText, block.suggestion)}</div>
    <div class="gramma2-block-actions">
      <button class="gramma2-block-apply" title="Apply">&#x2713;</button>
      <button class="gramma2-block-ignore" title="Skip">&#x2715;</button>
    </div>
  </div>`;
}

function renderReviewInline(original, suggestion) {
  if (_diffView) return renderDiffHtml(original, suggestion);
  return `<span class="gramma2-block-before">${escapeHtml(original)}</span>
    <span class="gramma2-block-after">${escapeHtml(suggestion)}</span>`;
}

function showBlockList() {
  if (aggressiveApplyAll) return;

  const pending = reviewBlocks.filter(b => b.status === "ready").length;
  const unresolved = reviewBlocks.filter(b =>
    b.status !== "applied" && b.status !== "ignored"
  ).length;

  // Everything decided — nothing left to show.
  if (unresolved === 0) {
    const anyReviewed = reviewBlocks.some(b => b.suggestion !== null);
    if (anyReviewed) showReviewDone();
    else contentEl.innerHTML = '<div class="gramma2-no-changes">No changes suggested</div>';
    return;
  }

  const waiting = reviewBlocks.filter(b =>
    b.status === "queued" || b.status === "in_flight"
  ).length;
  const label = waiting > 0
    ? `<b>${pending}</b> ready · ${waiting} on the way`
    : `<b>${pending}</b> suggestion${pending === 1 ? "" : "s"}`;

  contentEl.innerHTML = `
    <div class="gramma2-review-header">
      <span class="gramma2-review-count">${label}</span>
      <button class="gramma2-diff-toggle" title="Switch how changes are shown"><span class="${_diffView ? "gramma2-seg-on" : ""}">changes</span><span class="${_diffView ? "" : "gramma2-seg-on"}">before/after</span></button>
    </div>
    <div class="gramma2-block-list">
      ${reviewBlocks.map(renderBlockRow).join("")}
    </div>
    <div class="gramma2-review-actions">
      <button class="gramma2-btn-primary gramma2-apply-all-remaining">Apply all</button>
      <button class="gramma2-btn-secondary gramma2-cancel-review">Cancel</button>
      <span class="gramma2-review-remaining">${unresolved} left</span>
    </div>`;

  contentEl.querySelectorAll("button").forEach(btn => {
    btn.addEventListener("mousedown", (e) => e.preventDefault());
  });
  wireDiffToggle(showBlockList);

  contentEl.querySelectorAll(".gramma2-block-row").forEach(row => {
    const index = Number(row.dataset.index);
    // Hovering a row shows where in the field that suggestion belongs. The
    // sequential UI highlighted the block under review; with every row on
    // screen at once, hover is the natural equivalent.
    row.addEventListener("mouseenter", () => {
      const block = reviewBlocks[index];
      if (block && !block.domBlock) highlightReviewItem(block);
    });
    const apply = row.querySelector(".gramma2-block-apply");
    const ignore = row.querySelector(".gramma2-block-ignore");
    const retry = row.querySelector(".gramma2-block-retry");
    if (apply) apply.addEventListener("click", () => applyBlockAt(index));
    if (ignore) ignore.addEventListener("click", () => ignoreBlockAt(index));
    if (retry) retry.addEventListener("click", () => {
      const block = reviewBlocks[index];
      block.status = "queued";
      dispatchBlock(block);
      showBlockList();
    });
  });

  contentEl.querySelector(".gramma2-apply-all-remaining")
    .addEventListener("click", () => applyAllRemainingBlocks());
  contentEl.querySelector(".gramma2-cancel-review")
    .addEventListener("click", () => hidePopup());
}

function ignoreBlockAt(index) {
  reviewBlocks[index].status = "ignored";
  scheduleMoreBlocks();
  showBlockList();
}




function applyBlockAt(index) {
  const block = reviewBlocks[index];

  // Block-local path for rich contenteditable
  if (block.domBlock) {
    isApplyingBlock = true;
    refreshBlockSpans(block.domBlock);
    const ok = replaceRangeInBlock(block.domBlock, block.startOffset, block.endOffset, block.suggestion);
    isApplyingBlock = false;
    if (ok) {
      const delta = block.suggestion.length - (block.endOffset - block.startOffset);
      block.status = "applied";
      // Only update offsets of later blocks in the SAME dom block
      for (let i = block.blockIndex + 1; i < reviewBlocks.length; i++) {
        if (reviewBlocks[i].domBlock === block.domBlock) {
          reviewBlocks[i].startOffset += delta;
          reviewBlocks[i].endOffset += delta;
        }
      }
      scheduleMoreBlocks();
      showBlockList();
      return;
    }
    // Fall through rather than doing a destructive whole-root replacement.
    console.warn("[gramma2] block-local apply failed, skipping block");
    block.status = "ignored";
    scheduleMoreBlocks();
    showBlockList();
    return;
  }

  // Plain text path
  const absStart = block.startOffset + textBaseOffset;
  const absEnd = block.endOffset + textBaseOffset;

  const fullText = getTextFromElement(popupTarget);
  const newText =
    fullText.slice(0, absStart) +
    block.suggestion +
    fullText.slice(absEnd);

  isApplyingBlock = true;
  setTextOnElement(popupTarget, newText);
  isApplyingBlock = false;

  const delta = block.suggestion.length - (block.endOffset - block.startOffset);
  block.status = "applied";

  for (let i = block.blockIndex + 1; i < reviewBlocks.length; i++) {
    reviewBlocks[i].startOffset += delta;
    reviewBlocks[i].endOffset += delta;
  }

  scheduleMoreBlocks();
  showBlockList();
}

function applyAllRemainingBlocks() {
  if (!popupTarget) return;

  // For rich CE with block-local mode, apply ready blocks sequentially
  // then switch to aggressive for remaining
  const readyBlocks = reviewBlocks.filter(b => b.status === "ready");
  if (readyBlocks.some(b => b.domBlock)) {
    isApplyingBlock = true;
    for (const block of readyBlocks) {
      if (block.domBlock) {
        refreshBlockSpans(block.domBlock);
        const ok = replaceRangeInBlock(block.domBlock, block.startOffset, block.endOffset, block.suggestion);
        if (ok) {
          block.status = "applied";
          const delta = block.suggestion.length - (block.endOffset - block.startOffset);
          for (let i = block.blockIndex + 1; i < reviewBlocks.length; i++) {
            if (reviewBlocks[i].domBlock === block.domBlock) {
              reviewBlocks[i].startOffset += delta;
              reviewBlocks[i].endOffset += delta;
            }
          }
        } else {
          block.status = "ignored";
          console.warn(`[gramma2] rich block ${block.blockIndex} failed during eager apply-all, ignoring`);
        }
      }
    }
    isApplyingBlock = false;

    const pending = reviewBlocks.filter(b => b.status === "queued" || b.status === "in_flight");
    if (pending.length === 0) {
      finishAggressiveApplyAll();
      return;
    }

    // Continue with aggressive mode for remaining blocks
    aggressiveApplyAll = true;
    scheduleMoreBlocks();
    showAggressiveProgress();
    return;
  }

  const pending = reviewBlocks.filter(b => b.status === "queued" || b.status === "in_flight");
  if (pending.length === 0) {
    finishAggressiveApplyAll();
    return;
  }

  aggressiveApplyAll = true;
  scheduleMoreBlocks();
  showAggressiveProgress();
}

function showAggressiveProgress() {
  const totalBlocks = reviewBlocks.length;
  const readyCount = reviewBlocks.filter(b =>
    b.status === "ready" || b.status === "applied" || b.status === "ignored"
  ).length;

  contentEl.innerHTML = `
    <div class="gramma2-aggressive">
      <div class="gramma2-loading">
        <div class="gramma2-spinner"></div>
        <span>Finishing remaining fixes...</span>
      </div>
      <div class="gramma2-aggressive-progress">${readyCount} of ${totalBlocks} blocks ready</div>
    </div>`;
}

function finishAggressiveApplyAll() {
  if (!popupTarget) return;

  const toApply = reviewBlocks.filter(b => b.status === "ready");

  // Step 1: Partition into rich (domBlock) and plain blocks
  const richBlocks = toApply.filter(b => b.domBlock);
  const plainBlocks = toApply.filter(b => !b.domBlock);

  // Step 2: Apply rich blocks block-locally — NEVER fall through to whole-field
  if (richBlocks.length > 0) {
    isApplyingBlock = true;
    const byBlock = new Map();
    for (const block of richBlocks) {
      if (!byBlock.has(block.domBlock)) byBlock.set(block.domBlock, []);
      byBlock.get(block.domBlock).push(block);
    }

    for (const [domBlock, group] of byBlock) {
      refreshBlockSpans(domBlock);
      const reversed = [...group].sort((a, b) => b.startOffset - a.startOffset);
      for (const block of reversed) {
        const ok = replaceRangeInBlock(block.domBlock, block.startOffset, block.endOffset, block.suggestion);
        if (ok) {
          block.status = "applied";
          // Update offsets of later blocks in the same domBlock
          const delta = block.suggestion.length - (block.endOffset - block.startOffset);
          for (let i = block.blockIndex + 1; i < reviewBlocks.length; i++) {
            if (reviewBlocks[i].domBlock === block.domBlock) {
              reviewBlocks[i].startOffset += delta;
              reviewBlocks[i].endOffset += delta;
            }
          }
          refreshBlockSpans(domBlock);
        } else {
          // Rich block failed — mark ignored, do NOT fall through to whole-field
          block.status = "ignored";
          console.warn(`[gramma2] rich block ${block.blockIndex} failed during aggressive apply-all, ignoring`);
        }
      }
    }
    isApplyingBlock = false;
  }

  // Step 3: Apply plain blocks separately via whole-field fallback (safe — offsets are global)
  if (plainBlocks.length > 0) {
    const reversed = [...plainBlocks].sort((a, b) => b.startOffset - a.startOffset);
    let fullText = getTextFromElement(popupTarget);
    for (const block of reversed) {
      const absStart = block.startOffset + textBaseOffset;
      const absEnd = block.endOffset + textBaseOffset;
      fullText = fullText.slice(0, absStart) + block.suggestion + fullText.slice(absEnd);
      block.status = "applied";
    }
    isApplyingBlock = true;
    setTextOnElement(popupTarget, fullText);
    isApplyingBlock = false;
  }

  // Step 4: Only hide when all blocks are resolved
  const unresolved = toApply.filter(b => b.status !== "applied" && b.status !== "ignored");
  if (unresolved.length === 0) {
    hidePopup();
  }
}

// ---------------------------------------------------------------------------
// Initialize DOM elements
// ---------------------------------------------------------------------------

iconEl = document.createElement("div");
iconEl.className = "gramma2-icon";
iconEl.setAttribute("role", "button");
iconEl.setAttribute("aria-label", "Open Gramma2");
const iconImageEl = document.createElement("img");
iconImageEl.className = "gramma2-icon-image";
iconImageEl.src = chrome.runtime.getURL("gramma2.png");
iconImageEl.alt = "";
iconEl.appendChild(iconImageEl);
iconEl.style.display = "none";
document.body.appendChild(iconEl);

popupEl = document.createElement("div");
popupEl.className = "gramma2-popup";
popupEl.style.display = "none";

toolbarEl = document.createElement("div");
toolbarEl.className = "gramma2-toolbar";
popupEl.appendChild(toolbarEl);

contentEl = document.createElement("div");
contentEl.className = "gramma2-content";
popupEl.appendChild(contentEl);

document.body.appendChild(popupEl);

// Make popup draggable via toolbar background
(function initDrag() {
  let dragging = false;
  let dragOffsetX = 0;
  let dragOffsetY = 0;

  toolbarEl.addEventListener("mousedown", (e) => {
    // Only drag from toolbar background, not from buttons/tabs
    if (e.target.closest(".gramma2-tab")) return;
    dragging = true;
    const rect = popupEl.getBoundingClientRect();
    dragOffsetX = e.clientX - rect.left;
    dragOffsetY = e.clientY - rect.top;
    e.preventDefault();
  });

  document.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const x = e.clientX - dragOffsetX + window.scrollX;
    const y = e.clientY - dragOffsetY + window.scrollY;
    popupEl.style.left = x + "px";
    popupEl.style.top = y + "px";
  });

  document.addEventListener("mouseup", () => {
    dragging = false;
  });
})();

// Focus tracking
document.addEventListener("focusin", (e) => {
  if (!_enabled) return;
  const target = getDeepActiveElement() || e.target;
  if (isEditableTextElement(target)) {
    currentElement = target;
    positionIcon(target);
  }
});

// Reposition icon when selection changes within an editable element
document.addEventListener("selectionchange", () => {
  if (!_enabled) return;
  if (!currentElement || popupEl.style.display !== "none") return;
  positionIcon(currentElement);
});

document.addEventListener("focusout", (e) => {
  const blurredElement = e.target;
  setTimeout(() => {
    if (currentElement && currentElement !== blurredElement) return;
    const active = document.activeElement;
    if (iconEl.contains(active) || popupEl.contains(active)) return;
    if (iconEl.matches(":hover") || popupEl.matches(":hover")) return;
    const nextActive = getDeepActiveElement();
    if (isEditableTextElement(nextActive)) {
      currentElement = nextActive;
      positionIcon(nextActive);
      return;
    }
    hideIcon();
    hidePopup();
    currentElement = null;
  }, 100);
});

// Icon click — prevent focus loss
iconEl.addEventListener("mousedown", (e) => {
  e.preventDefault();
  e.stopPropagation();
});

iconEl.addEventListener("click", () => {
  showPopupWithToolbar();
});

// Click-outside dismissal
document.addEventListener("mousedown", (e) => {
  if (popupEl.style.display !== "none" &&
      !popupEl.contains(e.target) &&
      !iconEl.contains(e.target)) {
    hidePopup();
  }
});

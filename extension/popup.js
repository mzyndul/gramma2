const enabledToggle = document.getElementById("enabled-toggle");
const toggle = document.getElementById("debug-toggle");
const serverInput = document.getElementById("server-address");
const savedHint = document.getElementById("saved-hint");
const apiKeyInput = document.getElementById("api-key");
const apiKeySavedHint = document.getElementById("api-key-saved-hint");
const testButton = document.getElementById("test-connection");
const testResult = document.getElementById("test-result");
const modelsList = document.getElementById("models-list");
const modelsStatus = document.getElementById("models-status");
const modelsRefresh = document.getElementById("models-refresh");

const DEFAULTS = {
  enabled: true,
  debugEnabled: false,
  serverAddress: "http://localhost:8555",
  // Must match GRAMMA2_API_KEY on the server; sent as the X-Gramma2-Key header.
  apiKey: "",
  // Full Ollama model names the user wants as tabs. Empty means Codex only.
  enabledModels: [],
  // Last list the server returned, so the popup still renders when it is down.
  cachedModels: [],
  cachedCodexAvailable: true,
  modelsFetchedAt: 0,
};

chrome.storage.local.get(DEFAULTS, (result) => {
  enabledToggle.checked = result.enabled;
  toggle.checked = result.debugEnabled;
  serverInput.value = result.serverAddress;
  apiKeyInput.value = result.apiKey;
  renderModels(result.cachedModels, result.enabledModels, result.cachedCodexAvailable);
  setStatusFromCache(result.modelsFetchedAt);
  fetchModels(result.serverAddress, result.apiKey);
});

// The sentence-by-sentence toggles were removed; their behaviour is now fixed
// in content.js. Drop the stale keys so they do not linger in storage.
chrome.storage.local.remove(["sbsLocal", "sbsCodex"]);

enabledToggle.addEventListener("change", () => {
  chrome.storage.local.set({ enabled: enabledToggle.checked });
});

toggle.addEventListener("change", () => {
  chrome.storage.local.set({ debugEnabled: toggle.checked });
});

let saveTimer;
serverInput.addEventListener("input", () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const value = currentServerAddress();
    chrome.storage.local.set({ serverAddress: value });
    savedHint.classList.add("visible");
    setTimeout(() => savedHint.classList.remove("visible"), 1500);
    chrome.storage.local.get({ apiKey: DEFAULTS.apiKey }, (result) => {
      fetchModels(value, result.apiKey);
    });
  }, 500);
});

let apiKeySaveTimer;
apiKeyInput.addEventListener("input", () => {
  clearTimeout(apiKeySaveTimer);
  apiKeySaveTimer = setTimeout(() => {
    const value = apiKeyInput.value.trim();
    chrome.storage.local.set({ apiKey: value });
    apiKeySavedHint.classList.add("visible");
    setTimeout(() => apiKeySavedHint.classList.remove("visible"), 1500);
    chrome.storage.local.get({ serverAddress: DEFAULTS.serverAddress }, (result) => {
      fetchModels(result.serverAddress, value);
    });
  }, 500);
});

modelsRefresh.addEventListener("click", () => {
  chrome.storage.local.get(
    { serverAddress: DEFAULTS.serverAddress, apiKey: DEFAULTS.apiKey },
    (result) => fetchModels(result.serverAddress, result.apiKey),
  );
});

function setStatus(text, isError) {
  modelsStatus.textContent = text;
  modelsStatus.classList.toggle("error", Boolean(isError));
}

function setStatusFromCache(fetchedAt) {
  if (!fetchedAt) return;
  setStatus(`List from ${new Date(fetchedAt).toLocaleString()}`, false);
}

const CONNECTION_TIMEOUT_MS = 5000;

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// Ask the server for its model list and say what the answer means. Both the
// "Test connection" button and the model list use this, so the same failure
// always reads the same way.
//
// Resolves (never rejects) with { kind, level, message, data }:
//   kind  — ok | ollama-down | auth | no-key | host | unreachable
//   level — ok | warning | error
async function queryServer(serverAddress, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONNECTION_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(`${serverAddress}/models`, {
      headers: { "X-Gramma2-Key": apiKey || "" },
      signal: controller.signal,
    });
  } catch (err) {
    return {
      kind: "unreachable",
      level: "error",
      message: `Cannot reach the server at ${serverAddress || "(no address)"}`,
    };
  } finally {
    clearTimeout(timer);
  }

  // The Host check answers in plain text, so read text and parse it ourselves.
  const raw = await response.text().catch(() => "");
  let data = {};
  try {
    data = JSON.parse(raw);
  } catch (err) {
    // Not JSON: only the Host check and foreign servers answer like that.
  }

  if (response.ok && Array.isArray(data.models)) {
    const codex = data.codex_available ? "available" : "not installed";
    return {
      kind: "ok",
      level: "ok",
      message: `Connected · Ollama: ${plural(data.models.length, "model")} · Codex: ${codex}`,
      data,
    };
  }
  if (response.status === 401) {
    return {
      kind: "auth",
      level: "error",
      message: apiKey ? "API key rejected" : "Enter the API key",
    };
  }
  if (response.status === 503 && data.error === "server has no API key configured") {
    return { kind: "no-key", level: "error", message: "Server has no GRAMMA2_API_KEY set" };
  }
  if (response.status === 503) {
    // The key was accepted — only Ollama is missing. Codex may still work.
    return {
      kind: "ollama-down",
      level: "warning",
      message: "Server and key OK, but Ollama is unreachable",
      data,
    };
  }
  if (response.status === 400) {
    return {
      kind: "host",
      level: "error",
      message:
        "Server refused the host name — use localhost or 127.0.0.1, or set GRAMMA2_ALLOWED_HOSTS",
    };
  }
  return {
    kind: "unreachable",
    level: "error",
    message: `Unexpected answer from ${serverAddress} (HTTP ${response.status})`,
  };
}

// Show a queryServer() result in the model list: render a fresh list, or keep
// the cached one and say why it could not be refreshed.
function applyModelsResult(result) {
  if (result.kind === "ok") {
    const { models, codex_available: codexAvailable } = result.data;
    chrome.storage.local.set({
      cachedModels: models,
      cachedCodexAvailable: codexAvailable,
      modelsFetchedAt: Date.now(),
    });
    chrome.storage.local.get({ enabledModels: [] }, (stored) => {
      // Set the count first: renderModels may replace it with a warning.
      setStatus(plural(models.length, "model"), false);
      renderModels(models, stored.enabledModels, codexAvailable);
    });
    return;
  }
  chrome.storage.local.get(DEFAULTS, (stored) => {
    const when = stored.modelsFetchedAt
      ? ` — showing list from ${new Date(stored.modelsFetchedAt).toLocaleString()}`
      : "";
    setStatus(`${result.message}${when}`, true);
  });
}

function fetchModels(serverAddress, apiKey) {
  modelsRefresh.disabled = true;
  return queryServer(serverAddress, apiKey)
    .then(applyModelsResult)
    .finally(() => {
      modelsRefresh.disabled = false;
    });
}

function currentServerAddress() {
  return serverInput.value.trim().replace(/\/+$/, "");
}

function showTestResult(result) {
  testResult.textContent = result.message;
  testResult.dataset.level = result.level;
}

testButton.addEventListener("click", () => {
  // Test what is typed, not what was last saved — and save it now rather than
  // leaving a pending debounce to overwrite it a moment later.
  clearTimeout(saveTimer);
  clearTimeout(apiKeySaveTimer);
  const serverAddress = currentServerAddress();
  const apiKey = apiKeyInput.value.trim();
  chrome.storage.local.set({ serverAddress, apiKey });

  testButton.disabled = true;
  testButton.textContent = "Testing…";
  testResult.textContent = "";
  delete testResult.dataset.level;
  modelsRefresh.disabled = true;

  queryServer(serverAddress, apiKey)
    .then((result) => {
      showTestResult(result);
      applyModelsResult(result);
    })
    .finally(() => {
      testButton.disabled = false;
      testButton.textContent = "Test connection";
      modelsRefresh.disabled = false;
    });
});

function renderModels(models, enabledModels, codexAvailable) {
  modelsList.innerHTML = "";

  // A model can stay selected after `ollama rm`, so show it as unavailable
  // rather than silently dropping the user's choice.
  const known = new Set(models.map((m) => m.name));
  const missing = enabledModels.filter((name) => !known.has(name));
  const rows = [
    ...models.map((m) => ({ ...m, available: true })),
    ...missing.map((name) => ({ name, label: name, available: false })),
  ];

  for (const row of rows) {
    modelsList.appendChild(buildModelRow(row, enabledModels.includes(row.name)));
  }

  if (!models.length && !missing.length) {
    setStatus("No models found", false);
  }
  if (!enabledModels.length && !codexAvailable) {
    setStatus("No models selected and Codex is unavailable", true);
  }
}

function buildModelRow(model, isChecked) {
  const row = document.createElement("div");
  row.className = "model-row" + (model.available ? "" : " unavailable");

  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = isChecked;
  checkbox.dataset.model = model.name;
  checkbox.id = `model-${model.name}`;

  const label = document.createElement("label");
  label.htmlFor = checkbox.id;
  label.textContent = model.label;
  label.title = model.available ? model.name : `${model.name} (not in Ollama)`;

  checkbox.addEventListener("change", () => {
    toggleModel(model.name, checkbox.checked);
  });

  row.appendChild(checkbox);
  row.appendChild(label);
  return row;
}

function toggleModel(name, isEnabled) {
  chrome.storage.local.get({ enabledModels: [] }, (result) => {
    const next = result.enabledModels.filter((m) => m !== name);
    if (isEnabled) next.push(name);
    chrome.storage.local.set({ enabledModels: next });
  });
}

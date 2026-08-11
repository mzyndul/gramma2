const enabledToggle = document.getElementById("enabled-toggle");
const toggle = document.getElementById("debug-toggle");
const serverInput = document.getElementById("server-address");
const savedHint = document.getElementById("saved-hint");
const modelsList = document.getElementById("models-list");
const modelsStatus = document.getElementById("models-status");
const modelsRefresh = document.getElementById("models-refresh");

const DEFAULTS = {
  enabled: true,
  debugEnabled: false,
  serverAddress: "http://localhost:8555",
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
  renderModels(result.cachedModels, result.enabledModels, result.cachedCodexAvailable);
  setStatusFromCache(result.modelsFetchedAt);
  fetchModels(result.serverAddress);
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
    const value = serverInput.value.replace(/\/+$/, "");
    chrome.storage.local.set({ serverAddress: value });
    savedHint.classList.add("visible");
    setTimeout(() => savedHint.classList.remove("visible"), 1500);
    fetchModels(value);
  }, 500);
});

modelsRefresh.addEventListener("click", () => {
  chrome.storage.local.get({ serverAddress: DEFAULTS.serverAddress }, (result) => {
    fetchModels(result.serverAddress);
  });
});

function setStatus(text, isError) {
  modelsStatus.textContent = text;
  modelsStatus.classList.toggle("error", Boolean(isError));
}

function setStatusFromCache(fetchedAt) {
  if (!fetchedAt) return;
  setStatus(`List from ${new Date(fetchedAt).toLocaleString()}`, false);
}

function fetchModels(serverAddress) {
  modelsRefresh.disabled = true;
  fetch(`${serverAddress}/models`)
    .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
    .then(({ ok, data }) => {
      if (!ok) throw new Error(data.error || "server error");
      const fetchedAt = Date.now();
      chrome.storage.local.set({
        cachedModels: data.models,
        cachedCodexAvailable: data.codex_available,
        modelsFetchedAt: fetchedAt,
      });
      chrome.storage.local.get({ enabledModels: [] }, (result) => {
        // Set the count first: renderModels may replace it with a warning.
        setStatus(`${data.models.length} models`, false);
        renderModels(data.models, result.enabledModels, data.codex_available);
      });
    })
    .catch((err) => {
      // Keep whatever is already rendered from cache — only say it is stale.
      chrome.storage.local.get(DEFAULTS, (result) => {
        const when = result.modelsFetchedAt
          ? ` — showing list from ${new Date(result.modelsFetchedAt).toLocaleString()}`
          : "";
        setStatus(`Cannot reach server${when}`, true);
      });
    })
    .finally(() => {
      modelsRefresh.disabled = false;
    });
}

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

const DEFAULT_SERVER = "http://localhost:8555";

function getSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get({ serverAddress: DEFAULT_SERVER, apiKey: "" }, resolve);
  });
}

// POST to the server with the API key. Resolves with the parsed JSON body and
// rejects with a message the overlay can show as-is.
async function postToServer(path, body) {
  const { serverAddress, apiKey } = await getSettings();
  const response = await fetch(`${serverAddress}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Gramma2-Key": apiKey },
    body: JSON.stringify(body),
  });
  if (response.status === 401) {
    throw new Error("API key rejected — set it in the Gramma2 popup");
  }
  if (!response.ok) throw new Error(`Server error: ${response.status}`);
  return response.json();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "debug-log") {
    postToServer("/debug-log", {
      session_id: message.session_id,
      event: message.event,
      payload: message.payload,
      timestamp: message.timestamp,
    })
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ error: err.message }));

    return true;
  }

  if (message.action === "improve") {
    const body = {
      text: message.text,
      backend: message.backend,
      debug_session_id: message.debug_session_id,
      debug_request_id: message.debug_request_id,
    };
    if (message.model) body.model = message.model;
    if (message.context) body.context = message.context;
    postToServer("/improve", body)
      .then(data => sendResponse({ suggestions: data.suggestions, format: data.format }))
      .catch(err => sendResponse({ error: err.message }));

    return true;
  }

  if (message.action === "improve-block") {
    postToServer("/improve", {
      text: message.text,
      backend: message.backend,
      model: message.model,
      debug_session_id: message.debug_session_id,
      debug_request_id: message.debug_request_id,
    })
      .then(data => sendResponse({
        sessionId: message.sessionId,
        blockIndex: message.blockIndex,
        suggestion: data.suggestions[0]
      }))
      .catch(err => sendResponse({ error: err.message }));

    return true;
  }

  if (message.action === "improve-batch") {
    postToServer("/improve-batch", {
      sentences: message.sentences,
      backend: message.backend,
      model: message.model,
      debug_session_id: message.debug_session_id,
      debug_request_id: message.debug_request_id,
    })
      .then(data => sendResponse({ results: data.results }))
      .catch(err => sendResponse({ error: err.message }));

    return true;
  }
});

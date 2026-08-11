const DEFAULT_SERVER = "http://localhost:8555";

function getServerAddress() {
  return new Promise((resolve) => {
    chrome.storage.local.get({ serverAddress: DEFAULT_SERVER }, (result) => {
      resolve(result.serverAddress);
    });
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "debug-log") {
    getServerAddress().then(server => {
      fetch(`${server}/debug-log`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: message.session_id,
          event: message.event,
          payload: message.payload,
          timestamp: message.timestamp,
        })
      })
        .then(response => {
          if (!response.ok) throw new Error(`Server error: ${response.status}`);
          return response.json();
        })
        .then(data => sendResponse(data))
        .catch(err => sendResponse({ error: err.message }));
    });

    return true;
  }

  if (message.action === "improve") {
    getServerAddress().then(server => {
      const body = {
        text: message.text,
        backend: message.backend,
        debug_session_id: message.debug_session_id,
        debug_request_id: message.debug_request_id,
      };
      if (message.model) body.model = message.model;
      if (message.context) body.context = message.context;
      fetch(`${server}/improve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      })
        .then(response => {
          if (!response.ok) throw new Error(`Server error: ${response.status}`);
          return response.json();
        })
        .then(data => sendResponse({ suggestions: data.suggestions, format: data.format }))
        .catch(err => sendResponse({ error: err.message }));
    });

    return true;
  }

  if (message.action === "improve-block") {
    getServerAddress().then(server => {
      fetch(`${server}/improve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: message.text,
          backend: message.backend,
          model: message.model,
          debug_session_id: message.debug_session_id,
          debug_request_id: message.debug_request_id,
        })
      })
        .then(response => {
          if (!response.ok) throw new Error(`Server error: ${response.status}`);
          return response.json();
        })
        .then(data => sendResponse({
          sessionId: message.sessionId,
          blockIndex: message.blockIndex,
          suggestion: data.suggestions[0]
        }))
        .catch(err => sendResponse({ error: err.message }));
    });

    return true;
  }

  if (message.action === "improve-batch") {
    getServerAddress().then(server => {
      fetch(`${server}/improve-batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sentences: message.sentences,
          backend: message.backend,
          model: message.model,
          debug_session_id: message.debug_session_id,
          debug_request_id: message.debug_request_id,
        })
      })
        .then(response => {
          if (!response.ok) throw new Error(`Server error: ${response.status}`);
          return response.json();
        })
        .then(data => sendResponse({ results: data.results }))
        .catch(err => sendResponse({ error: err.message }));
    });

    return true;
  }
});

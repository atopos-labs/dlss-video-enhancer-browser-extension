
const hostName = "com.dlss_for_youtube.host";
let owner;

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "dlss-player" || port.sender.frameId !== 0 || !port.sender.tab) {
    port.disconnect();
    return;
  }
  if (owner) {
    port.postMessage({ error: "Another tab is using DLSS." });
    return;
  }

  owner = port;
  const native = chrome.runtime.connectNative(hostName);
  let closed = false;
  native.onMessage.addListener(message => {
    if (!closed) port.postMessage(message);
  });
  native.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message || "The DLSS helper stopped.";
    if (closed) return;
    port.postMessage({ error });
    if (owner === port) owner = undefined;
  });
  port.onDisconnect.addListener(() => {
    closed = true;
    native.disconnect();
    if (owner === port) owner = undefined;
  });
});

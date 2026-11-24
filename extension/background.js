
const hostName = "com.dlss_for_youtube.host";
let owner;
const players = new Set();

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type === "active-video-frames" && sender.url === chrome.runtime.getURL("popup.html")) {
    reply([...players].filter(port => port.sender.tab.id === message.tabId).map(port => port.sender.frameId));
  }
  if (message?.type === "claim-frame-bridge" && sender.url === chrome.runtime.getURL("bridge.html") &&
      owner?.ticket && message.ticket === owner.ticket && sender.tab?.id === owner.port.sender.tab.id) {
    const {port, token, avc, inFlightLimit} = owner.transport;
    owner.ticket = undefined;
    reply({port, token, avc, inFlightLimit, parentOrigin:owner.port.sender.origin});
  }
});

chrome.runtime.onConnect.addListener(port => {
  if (!port.sender?.tab || !Number.isInteger(port.sender.frameId)) {
    port.disconnect();
    return;
  }
  if (port.name === "video-player") {
    players.add(port);
    port.onDisconnect.addListener(() => players.delete(port));
    return;
  }
  if (port.name !== "dlss-player") { port.disconnect(); return; }
  if (owner) {
    port.postMessage({ error: "Another video is using DLSS." });
    return;
  }

  const current = {port};
  owner = current;
  const native = chrome.runtime.connectNative(hostName);
  let closed = false;
  native.onMessage.addListener(message => {
    if (closed || owner !== current) return;
    if (message.error) { port.postMessage({error:message.error}); return; }
    const {port:localPort, token, avc, inFlightLimit, streamingInFlightLimit, ...capabilities} = message;
    if (current.transport || !Number.isInteger(localPort) || localPort < 1 || localPort > 65535 || !/^[a-f0-9]{64}$/.test(token)) return;
    current.ticket = crypto.randomUUID();
    const limit = avc ? streamingInFlightLimit ?? inFlightLimit : inFlightLimit;
    current.transport = {port:localPort, token, avc:avc === true, inFlightLimit:Math.max(1, Math.min(6, Number(limit) || 1))};
    port.postMessage({ticket:current.ticket, avc, inFlightLimit, streamingInFlightLimit, ...capabilities});
  });
  native.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message || "The DLSS helper stopped.";
    if (closed) return;
    port.postMessage({ error });
    if (owner === current) owner = undefined;
  });
  port.onDisconnect.addListener(() => {
    closed = true;
    native.disconnect();
    if (owner === current) owner = undefined;
  });
});

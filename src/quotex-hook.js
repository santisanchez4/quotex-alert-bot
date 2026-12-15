// Step 1 of the in-page engine: paste into the Quotex DEMO page before the engine script.
// Captures the page's WebSocket into window.__qxSock on its next send (the ~25s ping, or any UI action).
// Diagnostics: every socket close (code, reason, tab visibility, socket age) and every tab visibility change
// are appended to localStorage "qx_closes".
if (!WebSocket.prototype.__origSend) WebSocket.prototype.__origSend = WebSocket.prototype.send;
(() => {
  const logEv = o => { try { const k = "qx_closes", a = JSON.parse(localStorage.getItem(k) || "[]"); a.push(Object.assign({ t: new Date().toISOString().slice(0, 19), vis: document.visibilityState, focus: document.hasFocus() }, o)); localStorage.setItem(k, JSON.stringify(a.slice(-300))); } catch (e) {} };
  if (!window.__qxVisHooked) { window.__qxVisHooked = true; document.addEventListener("visibilitychange", () => logEv({ ev: "visibility" })); window.addEventListener("freeze", () => logEv({ ev: "freeze" })); window.addEventListener("resume", () => logEv({ ev: "resume" })); }
  WebSocket.prototype.send = function (d) {
    try {
      if (!this.__hooked) {
        this.__hooked = true; window.__qxSock = this; const born = Date.now();
        logEv({ ev: "open", url: this.url.replace(/\?.*/, "") });
        this.addEventListener("close", e => logEv({ ev: "close", code: e.code, reason: e.reason, clean: e.wasClean, ageS: Math.round((Date.now() - born) / 1000) }));
      }
    } catch (e) {}
    return WebSocket.prototype.__origSend.call(this, d);
  };
})();
"hook installed — wait until window.__qxSock is set, then paste the engine";

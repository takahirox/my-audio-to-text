// Browser communication belongs to concrete adapters, outside Pipeline.
export class PageConnection {
  constructor(target, onEvent = () => {}, port) {
    if (!Number.isInteger(target?.tabId) || typeof target.documentId !== 'string') throw Error('Invoke the toolbar on a normal page first.');
    this.target = { ...target }; this.pending = new Map(); this.nextRequest = 0;
    // Offscreen callers supply an authenticated runtime-port relay; Live uses
    // the direct tab adapter. Request/sequence handling is identical.
    this.port = port || chrome.tabs.connect(target.tabId, { name: target.portName || 'local-page-target', documentId: target.documentId });
    this.port.onMessage.addListener(message => {
      if (message.event) { onEvent(message); return; }
      const pending = this.pending.get(message.request);
      if (!pending) return;
      this.pending.delete(message.request); clearTimeout(pending.timer);
      if (message.error) pending.reject(Error(message.error)); else pending.resolve(message.result);
    });
    this.port.onDisconnect.addListener(() => {
      const message = chrome.runtime.lastError?.message;
      this.close(); onEvent({ event: 'ended', error: message || 'Page disconnected. Stop and invoke its toolbar action again.' });
    });
  }
  request(action, values = {}) {
    if (this.closed) return Promise.reject(Error('Page target detached. Stop and invoke its toolbar action again.'));
    const request = ++this.nextRequest;
    return new Promise((resolve, reject) => {
      // Stop can drain the bounded queue of browser edits, each with a short
      // preflight and reconciliation wait. Other RPCs keep the usual timeout.
      const timer = setTimeout(() => { this.pending.delete(request); reject(Error('Page operation expired. Stop and invoke its toolbar action again.')); }, action === 'stop' ? 40000 : 10000);
      this.pending.set(request, { resolve, reject, timer });
      try { this.port.postMessage({ ...values, capability: this.target.capability, action, request }); }
      catch (error) { clearTimeout(timer); this.pending.delete(request); reject(error); }
    });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(Error('Page target detached.')); }
    this.pending.clear(); this.port.disconnect();
  }
}
export async function authorizePage(tabId) {
  if (!Number.isInteger(tabId)) throw Error('Invoke the toolbar action on the target tab first.');
  // Only the explicitly invoked top-level document. Chrome enforces activeTab.
  const [result] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['extension/text-insertion.js', 'extension/page-agent.js'], world: 'ISOLATED' });
  if (!result?.documentId) throw Error('This page cannot be targeted. Use a normal web page and invoke its toolbar action.');
  const target = { tabId, documentId: result.documentId };
  const connection = new PageConnection(target);
  try { const description = await connection.request('describe'); return { ...target, label: `${description.label} · tab ${tabId} · top frame` }; }
  finally { connection.close(); }
}

export async function observePageSelection(target, publish, signal, unavailable, connectionFactory = (...args) => new PageConnection(...args)) {
  if (!target) throw Error('Invoke the toolbar on a normal page, then Start in Live.');
  signal.throwIfAborted();
  const connection = connectionFactory(target, event => {
    if (event.event === 'selection') publish(event.text);
    if (event.event === 'ended') unavailable(Error(event.error));
  });
  signal.addEventListener('abort', () => connection.close(), { once: true });
  await connection.request('observe-selection');
}

// One document port per running Live execution. Only send presentation data,
// keeping the owner-bound invoke callbacks in the extension.
export class FloatingPageActions {
  constructor(report, connect = (...args) => new PageConnection(...args)) {
    this.report = report;
    this.connect = connect;
  }
  update(view, target) {
    const id = view.state === 'running' && view.activeSessionId;
    const actions = id ? view.graphActions.filter(action => action.presentation === 'floating') : [];
    if (this.owner && (this.owner.id !== id || !actions.length)) {
      const previous = this.owner;
      this.owner = null;
      previous.port?.close();
      this.report('');
    }
    if (!actions.length) return;
    const owner = this.owner ??= { id };
    const unavailable = () => {
      if (this.owner !== owner || owner.failed) return;
      owner.failed = true;
      owner.port?.close();
      this.report('Floating Buttons unavailable. Invoke the toolbar on a normal page and start a new session.');
    };
    // Chrome reports loading even for same-document history changes. Once
    // connected, the document-bound port reports pagehide or disconnection.
    if (!owner.port && !target) return unavailable();
    if (owner.failed) return;
    const buttons = actions.map(({ id, label, disabled, reason }) => ({ id, label, disabled, reason }));
    const snapshot = JSON.stringify(buttons);
    if (owner.snapshot === snapshot) return;
    owner.snapshot = snapshot;
    try {
      owner.port ??= this.connect(target, event => {
        if (this.owner !== owner || owner.failed) return;
        if (event.event === 'ended') unavailable();
        if (event.event === 'press') void actions.find(action => action.id === event.id)?.invoke();
      });
      void owner.port.request('floating-actions', { buttons, name: view.activeGraphName }).catch(unavailable);
    } catch { unavailable(); }
  }
}

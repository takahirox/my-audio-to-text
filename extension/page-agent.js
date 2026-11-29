// Injected only for the toolbar-invoked top-level document, in Chrome's ISOLATED world.
// No page-world messages, evaluated strings, HTML insertion or frame traversal.
(() => {
  if (globalThis.localTextPageAgent) return;
  globalThis.localTextPageAgent = true;
  const { editable, field, active, Delivery } = LocalTextInsertion;
  // Keep only an actually focused element, never search for arbitrary fields.
  // Chrome retains activeElement while Live steals window focus. Some editors
  // blur on window deactivation; retain their last trusted focus in that case.
  let previousFocus = editable(active()) ? active() : null;
  let selectedField = null, selectionRevision = 0;
  function selectField(element) {
    selectedField = editable(element) ? element : null;
    selectionRevision++;
  }
  document.addEventListener('focusin', event => {
    if (!event.isTrusted) return;
    const element = field(event.composedPath()[0]);
    previousFocus = editable(element) ? element : null;
  }, true);
  document.addEventListener('focusout', event => {
    if (!event.isTrusted) return;
    if (event.relatedTarget) previousFocus = null;
    else queueMicrotask(() => { if (document.hasFocus()) previousFocus = null; });
  }, true);
  document.addEventListener('pointerdown', event => {
    if (!event.isTrusted) return;
    selectField(field(event.composedPath()[0]));
    // A deliberate click elsewhere supersedes old focus, even on a nonfocusable
    // element. Dynamic comment activation will then provide a real focusin.
    if (field(event.composedPath()[0]) !== previousFocus) previousFocus = null;
  }, true);
  document.addEventListener('keyup', event => {
    if (event.isTrusted && event.key === 'Tab') selectField(active());
  }, true);
  window.addEventListener('pagehide', () => { previousFocus = null; });
  function focusedField() {
    const element = active();
    // Frames and unsupported controls supersede retained focus even if blurred.
    if (element && ![document.body, document.documentElement].includes(element)) {
      return element;
    }
    return !document.hasFocus() && editable(previousFocus) ? previousFocus : null;
  }
  const ownControl = element => element?.closest?.('[data-local-web-voice], [data-local-text-recovery]');
  function protectedText(element) {
    if (!(element instanceof HTMLElement)) return false;
    const autocomplete = element.getAttribute('autocomplete')?.toLowerCase().split(/\s+/) || [];
    return (element instanceof HTMLInputElement && element.type === 'password')
      || autocomplete.some(token => /^(?:current-password|new-password|one-time-code|cc-.*)$/.test(token))
      || /^(?:disc|circle|square)$/.test(getComputedStyle(element).webkitTextSecurity);
  }
  function selectedText() {
    const element = active();
    if (ownControl(document.activeElement)) return;
    if (element instanceof HTMLIFrameElement || protectedText(element)) return '';
    if ((element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) && element.selectionStart !== null) {
      return element.value.slice(element.selectionStart, element.selectionEnd);
    }
    const selection = document.getSelection();
    const parent = node => node instanceof Element ? node : node?.parentElement;
    if (ownControl(parent(selection?.anchorNode)) || ownControl(parent(selection?.focusNode))) return;
    if (protectedText(parent(selection?.anchorNode)) || protectedText(parent(selection?.focusNode))) return '';
    return selection?.toString() ?? '';
  }
  function observeSelection(send, ended) {
    const controller = new AbortController();
    const options = { signal: controller.signal, capture: true };
    let latest;
    function sample(initial = false) {
      // Losing window focus to Live is not a change in the target document.
      if (controller.signal.aborted || (!initial && !document.hasFocus())) return;
      const text = selectedText();
      if (text === undefined || text === latest) return;
      latest = text;
      send(text);
    }
    const changed = () => sample();
    for (const event of ['selectionchange', 'select', 'input', 'focusin']) document.addEventListener(event, changed, options);
    window.addEventListener('focus', changed, options);
    window.addEventListener('pagehide', ended, options);
    sample(true);
    return () => controller.abort();
  }
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'local-page-target' || port.sender?.id !== chrome.runtime.id) return;
    let disposed = false, output, recovery, stopSelection;
    const post = message => { if (!disposed) { try { port.postMessage(message); } catch { cleanup(); } } };
    function cleanup() {
      disposed = true;
      stopSelection?.(); stopSelection = null;
      output?.delivery?.dispose(); output = null; recovery?.remove(); recovery = null;
    }
    port.onDisconnect.addListener(cleanup);
    async function command(message) {
      if (disposed) return;
      switch (message.action) {
        case 'describe': return { label: document.title.slice(0, 80) || 'Authorized page', frame: 'top frame' };
        case 'observe-selection': {
          if (stopSelection || port.sender?.url?.split(/[?#]/)[0] !== chrome.runtime.getURL('extension/recorder.html')) {
            throw Error('Selection requires an authorized Live window.');
          }
          stopSelection = observeSelection(text => post({ event: 'selection', text }), () => {
            post({ event: 'ended', error: 'Toolbar document navigated or closed.' });
            cleanup();
          });
          if (disposed) stopSelection();
          return true;
        }
        case 'output': {
          output?.delivery?.dispose(); recovery?.remove(); recovery = null;
          output = { last: -1 }; return true;
        }
        case 'append': {
          if (!output || !Number.isSafeInteger(message.sequence) || message.sequence < 0 || typeof message.text !== 'string' || message.text.length > 100000) throw Error('Invalid or inactive output session.');
          if (message.sequence <= output.last) return { duplicate: true };
          // Mark before editing: never retry an ambiguous DOM side effect.
          output.last = message.sequence;
          const element = focusedField();
          // Focus events can also come from script/reconciliation. Switching an
          // established target requires a new pointer or keyboard selection.
          if (output.delivery?.owner.element && !output.delivery.pending.length && element !== output.delivery.owner.element && editable(element) && selectedField === element && selectionRevision > output.selectionRevision) {
            output.delivery.dispose(); output.delivery = null;
          }
          if (!output.delivery) {
            const owner = output;
            output.selectionRevision = selectionRevision;
            // A targetless Delivery still owns a bounded queue. Selecting a
            // field later cannot replay it without the explicit Retry action.
            output.delivery = new Delivery(editable(element) ? element : null, (target = owner.delivery.owner.element) => !disposed && output === owner && focusedField() === target,
              delivery => {
                if (!delivery.pending.length) { recovery?.remove(); recovery = null; return; }
                recovery ||= LocalTextInsertion.recoveryView(delivery, () => delivery.owner.element);
                recovery.update();
              }, { allowInactiveNative: true, appendNative: true, changeEvent: true, allowInitialTarget: true });
          }
          // Retained text stays bound to its original target, if any.
          return output.delivery.append(message.sequence, message.text);
        }
        case 'stop': output?.delivery?.dispose(); output = null; recovery?.remove(); recovery = null; return true;
        default: throw Error('Unknown page operation.');
      }
    }
    let chain = Promise.resolve();
    port.onMessage.addListener(message => {
      if (disposed || !Number.isSafeInteger(message.request)) return;
      chain = chain.then(() => command(message)).then(result => post({ request: message.request, result }), error => post({ request: message.request, error: error.message }));
    });
  });
})();

// Injected only for the toolbar-invoked top-level document, in Chrome's ISOLATED world.
// No page-world messages, evaluated strings, HTML insertion or frame traversal.
(() => {
  if (globalThis.localTextPageAgent) return;
  globalThis.localTextPageAgent = true;
  const { editable, field, active, Delivery } = LocalTextInsertion;
  const stoppedRecoveries = new Set();
  // Keep only an actually focused element, never search for arbitrary fields.
  // Chrome retains activeElement while Live steals window focus. Some editors
  // blur on window deactivation; retain their last trusted focus in that case.
  let previousFocus = editable(active()) ? active() : null;
  let selectedField = null, selectionRevision = 0;
  function selectField(element) {
    // Preserve the trusted selection while the field is temporarily read-only.
    // Delivery still requires current focus and editability.
    selectedField = element;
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
  window.addEventListener('pagehide', () => {
    previousFocus = null;
    for (const discard of stoppedRecoveries) discard();
  });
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
    let disposed = false, output, stopSelection;
    const post = message => { if (!disposed) { try { port.postMessage(message); } catch { cleanup(); } } };
    function cleanup() {
      disposed = true;
      stopSelection?.(); stopSelection = null;
      output?.listeners.abort(); output?.delivery.dispose(); output = null;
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
          output?.listeners.abort(); output?.delivery.dispose();
          for (const discard of stoppedRecoveries) discard();
          const owner = output = { selectionRevision, listeners: new AbortController() };
          let recovery, eligibilityTimer, waiting = false;
          const eligibleFocus = () => {
            const element = active();
            return document.hasFocus() && editable(element) ? element : null;
          };
          function stopEligibilityCheck() {
            clearInterval(eligibilityTimer);
            eligibilityTimer = undefined;
          }
          owner.listeners.signal.addEventListener('abort', stopEligibilityCheck, { once: true });
          function discard() {
            owner.delivery.dispose();
            stoppedRecoveries.delete(discard);
          }
          owner.discard = discard;
          owner.delivery = new Delivery(null, () => !disposed && output === owner, delivery => {
            const pendingDelivery = !!delivery.nextPending;
            // A field can become writable while staying focused. Sample only
            // with retryable text pending; wake still enforces target authorization.
            if (owner.listeners.signal.aborted || !pendingDelivery) stopEligibilityCheck();
            else if (eligibilityTimer === undefined) {
              let previous = eligibleFocus();
              eligibilityTimer = setInterval(() => {
                const current = eligibleFocus();
                const becameEligible = current && current !== previous;
                previous = current;
                if (becameEligible) void delivery.wake();
              }, 250);
            }
            if (pendingDelivery !== waiting) {
              waiting = pendingDelivery;
              post({ event: 'output-waiting', waiting });
            }
            if (!delivery.pending.length) { recovery?.remove(); recovery = null; return; }
            recovery ||= LocalTextInsertion.recoveryView(delivery, () => delivery.owner.element, () => {
              if (delivery.finishing) discard();
            });
            recovery.update();
          }, {
            allowInactiveNative: true, appendNative: true, changeEvent: true, allowInitialTarget: true,
            targetFocused: target => focusedField() === target,
            focusedTarget() {
              const element = focusedField();
              if (!editable(element)) return null;
              // An established target can move with a trusted field selection
              // or when a page control opens an editor during a trusted click.
              if (owner.delivery.owner.element && element !== owner.delivery.owner.element &&
                  (selectedField !== element || selectionRevision <= owner.selectionRevision)) return null;
              owner.selectionRevision = selectionRevision;
              return element;
            },
            waitingMessage: 'Waiting for an input field. Focus a writable field in this tab to continue.',
          });
          const options = { capture: true, signal: owner.listeners.signal };
          const wake = event => { if (event.isTrusted) void owner.delivery.wake(); };
          let activatingClick, labelControl;
          document.addEventListener('focusin', event => {
            if (!event.isTrusted) return;
            const element = field(event.composedPath()[0]);
            // Scripted focus events also look trusted. An indirect selection
            // requires the trusted click to still be dispatching.
            if (activatingClick?.eventPhase && editable(element)) selectField(element);
            wake(event);
          }, options);
          document.addEventListener('compositionend', event => {
            // Chromium can mark compositionend as untrusted. It only wakes
            // delivery, which still checks the current target's authorization.
            if (field(event.composedPath()[0]) === active()) void owner.delivery.wake();
          }, options);
          document.addEventListener('pointerup', event => {
            if (selectedField && selectedField !== owner.delivery.owner.element) wake(event);
          }, options);
          document.addEventListener('click', event => {
            if (!event.isTrusted) return;
            const path = event.composedPath();
            activatingClick = !editable(field(path[0])) && !path.some(ownControl) ? event : null;
            const control = labelControl;
            labelControl = path.find(element => element instanceof HTMLLabelElement)?.control;
            // The browser forwards a trusted label click to its control after
            // focusing it. Scripted focus alone does not select the control.
            if (control && path[0] === control && active() === control) {
              selectField(control);
              wake(event);
            }
          }, options);
          document.addEventListener('keyup', event => { if (event.key === 'Tab') wake(event); }, options);
          window.addEventListener('focus', event => { if (event.target === window) wake(event); }, options);
          window.addEventListener('pagehide', cleanup, options);
          return true;
        }
        case 'append': {
          if (!output || !Number.isSafeInteger(message.sequence) || message.sequence < 0 || typeof message.text !== 'string' || message.text.length > 100000) throw Error('Invalid or inactive output session.');
          return output.delivery.append(message.sequence, message.text);
        }
        case 'stop': {
          const owner = output;
          if (!owner) return true;
          owner.listeners.abort();
          await owner.delivery.finish();
          if (output !== owner) return;
          output = null;
          if (owner.delivery.pending.length) stoppedRecoveries.add(owner.discard);
          else owner.discard();
          return true;
        }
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

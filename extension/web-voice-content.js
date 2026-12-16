// ISOLATED world, top HTTP(S) document only. No inference, page-world bridge,
// field discovery, persistent transcripts, or automatic capture.
(() => {
  if (globalThis.localWebVoice) { globalThis.localWebVoice(); return; }
  if (window.top !== window || !/^https?:$/.test(location.protocol)) return;
  // Google Material Symbols Outlined, 20dp, wght 400 / FILL 0 / GRAD 0.
  // Inlined local SVG paths; source revision and Apache-2.0: icons/material-symbols/.
  const iconPaths = {
    mic: 'M480-384q-50 0-85-35t-35-85v-240q0-50 35-85t85-35q50 0 85 35t35 85v240q0 50-35 85t-85 35Zm0-240Zm-36 480v-99q-98.8-13.1-163.4-87.05Q216-404 216-504h72q0 79.68 56.23 135.84 56.22 56.16 136 56.16Q560-312 616-368.16q56-56.16 56-135.84h72q0 100-64.6 173.95Q614.8-256.1 516-243v99h-72Zm36-312q20.4 0 34.2-13.8Q528-483.6 528-504v-240q0-20.4-13.8-34.2Q500.4-792 480-792q-20.4 0-34.2 13.8Q432-764.4 432-744v240q0 20.4 13.8 34.2Q459.6-456 480-456Z',
    stop: 'M336-624v288-288Zm-72 360v-432h432v432H264Zm72-72h288v-288H336v288Z',
    error: 'M479.79-288q15.21 0 25.71-10.29t10.5-25.5q0-15.21-10.29-25.71t-25.5-10.5q-15.21 0-25.71 10.29t-10.5 25.5q0 15.21 10.29 25.71t25.5 10.5ZM444-432h72v-240h-72v240Zm36.28 336Q401-96 331-126t-122.5-82.5Q156-261 126-330.96t-30-149.5Q96-560 126-629.5q30-69.5 82.5-122T330.96-834q69.96-30 149.5-30t149.04 30q69.5 30 122 82.5T834-629.28q30 69.73 30 149Q864-401 834-331t-82.5 122.5Q699-156 629.28-126q-69.73 30-149 30Zm-.28-72q130 0 221-91t91-221q0-130-91-221t-221-91q-130 0-221 91t-91 221q0 130 91 221t221 91Zm0-312Z',
    progress_activity: 'M480-96q-78.72 0-148.8-30.24-70.08-30.24-122.4-82.56-52.32-52.32-82.56-122.4Q96-401.28 96-480q0-79.68 30.22-149.28 30.21-69.6 82.49-121.92 52.28-52.32 122.3-82.56Q401.04-864 479.69-864 496-864 506-854t10 25.51q0 15.51-10 26T480-792q-129.67 0-220.84 90.5Q168-611 168-480.5T259.16-259q91.17 91 220.84 91 131 0 221.5-91.16Q792-350.33 792-480q0-16 10.49-26t26-10Q844-516 854-506q10 10 10 26.31 0 78.65-30.24 148.68-30.24 70.02-82.56 122.3-52.32 52.28-121.92 82.49Q559.68-96 480-96Z',
  };
  const controlSize = 36, gap = 6, viewportInset = 4;
  const { editable, field, native, value, saveCaret, active, Delivery } = LocalTextInsertion;
  let control, enabled = false, disposed = true, target, session, host, button, status, observer, timer, state = 'idle';
  let recovery, recoveryView;
  let listeners, menu, menuCaret, choices = [], defaultId = null;
  const positionKey = 'web-microphone-position-v1';
  const validPosition = value => ['auto', 'left', 'right'].includes(value) ? value : 'auto';
  let microphonePosition = 'auto', positionRevision = 0;
  const initialPositionRevision = positionRevision;
  void chrome.storage.local.get(positionKey).then(saved => {
    if (positionRevision !== initialPositionRevision) return;
    microphonePosition = validPosition(saved[positionKey]); schedulePosition();
  }).catch(() => {});
  let placementFrame;
  function schedulePosition() {
    if (placementFrame || !enabled) return;
    placementFrame = requestAnimationFrame(() => { placementFrame = null; position(); });
  }
  function send(message) { try { control?.postMessage({ capability: session?.capability, ...message }); } catch { disable(); } }
  function stateUI(next, error = '') {
    state = next;
    if (session) closeMenu();
    if (next === 'stopping' || next === 'error') session?.displays.clear();
    host?.setAttribute('data-voice-state', next);
    if (!button) return;
    const diagnostic = error || (next === 'recording' ? session?.delivery?.pending.length ? 'Waiting for the original input field.' : session?.notice : '');
    const labels = { idle: recovery?.pending.length ? 'Review retained dictation' : 'Start voice typing', preparing: 'Preparing… Click to cancel', recording: 'Recording · Stop voice typing', stopping: 'Stopping…', error: 'Voice typing error · Retry' };
    const icon = { idle: 'mic', preparing: 'progress_activity', recording: 'stop', stopping: 'progress_activity', error: 'error' }[next];
    // Build SVG in the isolated world; no HTML parsing, font or resource requests.
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 -960 960 960');
    svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
    svg.dataset.icon = icon;
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', iconPaths[icon]); svg.append(path); button.replaceChildren(svg);
    button.setAttribute('aria-label', labels[next]); button.setAttribute('aria-description', 'Right-click or press Shift+F10 to start with a voice graph and save it as the default.'); button.title = diagnostic || labels[next]; host.title = diagnostic || labels[next]; button.disabled = next === 'stopping';
    button.dataset.state = next;
    status.textContent = diagnostic || (next === 'preparing' ? 'Preparing…' : next === 'recording' ? 'Recording' : next === 'stopping' ? 'Stopping…' : '');
    position();
  }
  function position() {
    if (!host || !target) return;
    const available = editable(target);
    // Layout checks already run on page mutations and on a timer. Detect
    // changes in writability even when the original field keeps focus.
    if (session) {
      const becameAvailable = available && session.fieldUnavailable;
      session.fieldUnavailable = !available;
      if (becameAvailable) wakeOutput();
    }
    if (!available) {
      if (session || recovery) {
        status.textContent = session ? 'Original input field unavailable.' : 'Stopped · text retained for review.';
      }
      else {
        if (state === 'error') host.style.setProperty('visibility', 'hidden', 'important');
        else removeWidget();
        return;
      }
    }
    // Keep the last control location when its editor disappears, but still
    // clamp it and restore modal access so recording can always be stopped.
    const rect = available ? target.getBoundingClientRect() : host.getBoundingClientRect(), viewport = window.visualViewport;
    const bounds = { left: (viewport?.offsetLeft || 0) + viewportInset, top: (viewport?.offsetTop || 0) + viewportInset,
      right: (viewport?.offsetLeft || 0) + (viewport?.width || innerWidth) - viewportInset,
      bottom: (viewport?.offsetTop || 0) + (viewport?.height || innerHeight) - viewportInset };
    // Keep active Stop/Cancel outside the page's inert subtree when a modal
    // opens, including when the original target is no longer available.
    const modal = (session || recovery) && LocalTextInsertion.activeModal(host);
    const parent = modal || document.documentElement;
    if (host.parentElement !== parent) parent.append(host);
    session?.displays.setParent(parent);
    const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
    // Placement is a field-relative preference; the opposite side and viewport
    // clamps keep idle microphones and active Stop/Cancel reachable at edges.
    const right = rect.right + gap, leftSide = rect.left - gap - controlSize;
    let left = microphonePosition === 'left' ? leftSide : right;
    if (microphonePosition === 'left' ? left < bounds.left : left + controlSize > bounds.right) {
      left = microphonePosition === 'left' ? right : leftSide;
    }
    if (!available) left = rect.left;
    const anchor = {
      left: clamp(left, bounds.left, bounds.right - controlSize),
      top: clamp((rect.top + rect.bottom - controlSize) / 2, bounds.top, bounds.bottom - controlSize),
    };
    const place = (left = anchor.left, top = anchor.top) => {
      host.style.setProperty('left', `${left}px`, 'important'); host.style.setProperty('top', `${top}px`, 'important');
      return host.getBoundingClientRect();
    };
    const aligned = rendered => Math.abs(rendered.left - anchor.left) < .5 && Math.abs(rendered.top - anchor.top) < .5 &&
      Math.abs(rendered.width - controlSize) < .5 && Math.abs(rendered.height - controlSize) < .5;
    let rendered = place();
    // A transformed containing block changes fixed coordinates. Correct a
    // translation once. An active control can escape other transforms via
    // the top layer to keep Stop/Cancel reachable.
    if (!aligned(rendered)) rendered = place(2 * anchor.left - rendered.left, 2 * anchor.top - rendered.top);
    const promote = () => {
      host.popover = 'manual';
      if (host.matches(':popover-open')) host.hidePopover();
      host.showPopover();
      return place();
    };
    if (session && !aligned(rendered)) promote();
    host.style.setProperty('visibility', !session && (rect.bottom < bounds.top || rect.top > bounds.bottom || rect.right < bounds.left || rect.left > bounds.right) ? 'hidden' : 'visible', 'important');
    // A later site overlay can outrank even the maximum z-index. Promote this
    // same active control to the top layer only when actual hit-testing says
    // it is unreachable (and re-promote if a newer popover covered it).
    if (session && host.getRootNode().elementFromPoint(anchor.left + controlSize / 2, anchor.top + controlSize / 2) !== host) {
      promote();
    }
    const scheme = getComputedStyle(target).colorScheme;
    host.dataset.theme = scheme === 'dark' || (scheme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
    // A non-interactive status bubble stays below the mic, or above it near
    // the bottom edge. Clamp it independently of the button's hit target.
    status.style.maxWidth = `${Math.max(1, Math.min(260, bounds.right - bounds.left))}px`;
    const top = anchor.top + controlSize + gap;
    if (status.textContent) {
      const { width, height } = status.getBoundingClientRect();
      const statusTop = clamp(top + height <= bounds.bottom ? top : anchor.top - gap - height, bounds.top, bounds.bottom - height);
      status.style.left = `${clamp(anchor.left + controlSize - width, bounds.left, bounds.right - width) - anchor.left}px`;
      status.style.top = `${statusTop - anchor.top}px`;
    }
  }
  function deliveryChanged(delivery) {
    if (delivery.disposed || !enabled) return;
    if (!delivery.pending.length) {
      recoveryView?.remove(); recoveryView = null;
      if (recovery === delivery) { recovery = null; delivery.dispose(); focus(); }
      if (session?.delivery === delivery) stateUI(state);
      return;
    }
    recoveryView ||= LocalTextInsertion.recoveryView(delivery, () => target, () => {
      if (session?.delivery === delivery) stateUI(state);
    });
    // Remember a field unavailable at delivery time, even if it recovers
    // before the next layout check.
    if (session?.delivery === delivery) session.fieldUnavailable ||= !editable(session.element);
    recoveryView.update();
    if (status) status.textContent = session
      ? delivery.nextPending ? 'Waiting for the original input field.' : 'Insertion uncertain. Review retained text.'
      : 'Stopped · text retained for review.';
  }
  function removeWidget() { closeMenu(); host?.remove(); host = button = status = null; if (!session) target = null; }
  function closeMenu(restore = false) {
    if (!menu) return;
    menu.remove(); menu = null; button?.setAttribute('aria-expanded', 'false'); button?.removeAttribute('aria-controls');
    if (restore && menuCaret && editable(menuCaret.element)) {
      const owner = menuCaret;
      owner.element.focus({ preventScroll: true });
      if (value(owner.element) === owner.expected) {
        if (native(owner.element)) owner.element.setSelectionRange(owner.start, owner.end, owner.direction);
        else { const selection = getSelection(); selection.removeAllRanges(); selection.addRange(owner.range); }
      }
    }
    menuCaret = null;
  }
  function openMenu(event) {
    if (!event.isTrusted || !enabled) return;
    event.preventDefault(); event.stopPropagation();
    if (session || ['preparing', 'recording', 'stopping'].includes(state) || !choices.length) return;
    if (menu) { closeMenu(true); return; }
    try { menuCaret = { element: target }; saveCaret(menuCaret); }
    catch (error) { stateUI('error', error.message); return; }
    stateUI('idle'); // The open menu replaces the choose-a-graph prompt.
    menu = document.createElement('div'); menu.className = 'graph-menu'; menu.id = 'voice-graph-menu'; menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Default voice graph');
    button.setAttribute('aria-expanded', 'true'); button.setAttribute('aria-controls', menu.id);
    for (const choice of choices) {
      const item = document.createElement('button'); item.type = 'button'; item.textContent = choice.name;
      item.setAttribute('role', 'menuitemradio'); item.setAttribute('aria-checked', String(choice.id === defaultId));
      item.tabIndex = -1;
      item.addEventListener('pointerdown', event => { if (event.isTrusted) event.preventDefault(); });
      item.addEventListener('click', event => {
        if (!menu?.contains(item)) return;
        startCapture(event, choice.id);
      });
      menu.append(item);
    }
    menu.addEventListener('keydown', event => {
      if (!event.isTrusted) return;
      const items = [...menu.children], index = items.indexOf(menu.getRootNode().activeElement);
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next].focus();
      } else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(true); }
      else if (event.key === 'Tab') { closeMenu(); button.focus(); }
    });
    button.getRootNode().append(menu);
    const rect = host.getBoundingClientRect();
    menu.style.minWidth = `${Math.max(1, Math.min(180, innerWidth - 8))}px`;
    menu.style.maxWidth = `${Math.max(1, innerWidth - 8)}px`;
    menu.style.maxHeight = `${Math.max(1, innerHeight - 8)}px`;
    const size = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(rect.left, innerWidth - size.width - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(rect.bottom + 6, innerHeight - size.height - 4))}px`;
    (menu.querySelector('[aria-checked="true"]') || menu.firstChild).focus({ preventScroll: true });
  }
  function abort(error) {
    if (session?.cancelRequested) return;
    if (session) {
      session.cancelRequested = true;
      session.delivery?.dispose(); recoveryView?.remove(); recoveryView = null;
      void session.capture?.stop(false).catch(() => {});
      send({ type: 'cancel', error });
      try { session.connection?.disconnect(); } catch { /* Context may have been revoked. */ }
    }
    // Keep ownership until the runtime acknowledges track/Worker cleanup.
    if (session && !session.admitted) { session.delivery?.dispose(); session = null; }
    stateUI('error', error);
  }
  async function stopCapture(owner) {
    if (owner.stopping) return;
    owner.stopping = true;
    const cancel = state !== 'recording';
    stateUI('stopping');
    if (cancel) {
      owner.cancelRequested = true;
      owner.delivery.dispose(); recoveryView?.remove(); recoveryView = null;
      void owner.capture.stop(false).catch(() => {});
      send({ type: 'cancel', error: 'Preparation canceled. Click the mic to retry.' });
      return;
    }
    try {
      await owner.capture.stop(true);
      if (session === owner && !owner.cancelRequested) send({ type: 'stop' });
    } catch (error) { if (session === owner) abort(error.message); }
  }
  function startCapture(event, graphId) {
    if (!event.isTrusted || !enabled || !control || session || recovery?.pending.length) return;
    const element = menuCaret?.element || target;
    closeMenu(true);
    if (graphId === undefined && !defaultId) { stateUI('error', 'Right-click the mic (or press Shift+F10) to choose a voice graph first.'); return; }
    try {
      if (target !== element || !editable(element)) throw Error('Focus a supported writable field first.');
      const owner = { element, capability: crypto.randomUUID(), displays: new LocalFloatingDisplays() };
      saveCaret(owner); session = owner;
      owner.delivery = new Delivery(element, () => enabled && session === owner && !owner.cancelRequested && !owner.outputDisconnected, deliveryChanged,
        { waitingMessage: 'Waiting for the original input field. Return to it to continue, or copy retained text.' });
      // Keyboard activation may focus the control. Restore only the verified
      // original selection captured before starting, never another editor.
      element.focus({ preventScroll: true });
      if (native(element)) element.setSelectionRange(owner.start, owner.end, owner.direction);
      else { const selection = getSelection(); selection.removeAllRanges(); selection.addRange(owner.range); }
      stateUI('preparing');
      owner.capture = new WebVoiceCapture(
        message => { if (session === owner && !owner.cancelRequested) send(message); },
        error => { if (session === owner) abort(error); });
      // Both native button and graph-item clicks (including Enter/Space) acquire
      // site-owned media synchronously, before any extension round trip or await.
      void owner.capture.acquire();
      if (session === owner && !owner.cancelRequested) {
        owner.admitted = true;
        send({ type: 'start', capability: owner.capability, ...(graphId === undefined ? {} : { graphId }) });
      }
    } catch (error) { abort(error.message); }
  }
  function widget(element) {
    target = element;
    if (!host) {
      host = document.createElement('div'); host.setAttribute('data-local-web-voice', '');
      host.style.cssText = `all:initial!important;position:fixed!important;z-index:2147483647!important;display:block!important;direction:ltr!important;width:${controlSize}px!important;height:${controlSize}px!important;`;
      const shadow = host.attachShadow({ mode: 'closed' }), style = document.createElement('style');
      style.textContent = `
        :host([hidden]){display:none!important}
        :host::backdrop{pointer-events:none!important;background:transparent!important}
        button,span{box-sizing:border-box;color-scheme:light;font-family:system-ui,sans-serif;
          background:#fff;color:#253041;box-shadow:0 2px 6px #0003}
        button{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;
          width:${controlSize}px;height:${controlSize}px;border:1px solid #98a2b3;border-radius:50%;padding:0;margin:0;
          font-size:14px;line-height:1;cursor:pointer;vertical-align:top;touch-action:manipulation}
        svg{display:block;flex:none;width:20px;height:20px;fill:currentColor;pointer-events:none}
        button:hover:not(:disabled){background:#edf1f7;border-color:#475467}
        button:focus-visible{outline:3px solid #4263eb;outline-offset:2px}
        button[data-state="recording"]{background:#fee4e2;color:#b42318;border-color:#b42318}
        button[data-state="recording"]:hover{background:#fecdca}
        button[data-state="error"]{color:#b42318;border-color:#b42318}
        button:disabled{cursor:wait;opacity:.65}
        button[data-state="preparing"] svg,button[data-state="stopping"] svg{animation:voice-spin 1s linear infinite}
        @keyframes voice-spin{to{transform:rotate(360deg)}}
        @media(prefers-reduced-motion:reduce){button svg{animation:none!important}}
        span{position:absolute;width:max-content;max-width:260px;padding:3px 6px;border:1px solid #98a2b3;
          border-radius:4px;font-size:12px;line-height:1.4;overflow-wrap:anywhere;pointer-events:none}
        span:empty{display:none}
        :host([data-theme="dark"]) button,:host([data-theme="dark"]) span{color-scheme:dark;background:#202833;color:#f2f4f7;border-color:#98a2b3}
        :host([data-theme="dark"]) button:hover:not(:disabled){background:#344054}
        :host([data-theme="dark"]) button[data-state="recording"]{background:#601b16;color:#ffdad6;border-color:#fda29b}
        :host([data-theme="dark"]) button[data-state="recording"]:hover{background:#7a271a}
        :host([data-theme="dark"]) button[data-state="error"]{color:#fda29b;border-color:#fda29b}
        @media(forced-colors:active){
          button,span,:host([data-theme]) button,:host([data-theme]) span{background:Canvas;color:CanvasText;border-color:ButtonText;box-shadow:none}
          button[data-state="recording"],:host([data-theme]) button[data-state="recording"]{background:Highlight;color:HighlightText;border-color:Highlight}
          button:focus-visible{outline-color:Highlight}
        }
      `;
      style.textContent += `
        .graph-menu{position:fixed;box-sizing:border-box;min-width:180px;width:max-content;max-width:300px;
          padding:4px;border:1px solid #98a2b3;border-radius:6px;background:#fff;box-shadow:0 3px 12px #0004;
          overflow:auto;color-scheme:light;font-family:system-ui,sans-serif}
        .graph-menu button{display:flex;justify-content:flex-start;width:100%;height:auto;min-height:32px;
          padding:7px 10px;border:0;border-radius:3px;box-shadow:none;font-size:13px;line-height:1.4;text-align:left;overflow-wrap:anywhere}
        .graph-menu button::before{content:'✓';visibility:hidden;flex:none;width:18px}
        .graph-menu button[aria-checked="true"]::before{visibility:visible}
        .graph-menu button:focus{outline:2px solid #4263eb;outline-offset:-2px;background:#edf1f7}
        :host([data-theme="dark"]) .graph-menu{background:#202833;color-scheme:dark}
        :host([data-theme="dark"]) .graph-menu button:focus{background:#344054}
        @media(forced-colors:active){.graph-menu{background:Canvas;border-color:ButtonText}}
      `;
      button = document.createElement('button'); button.type = 'button';
      button.setAttribute('aria-keyshortcuts', 'Shift+F10 Alt+ArrowDown'); button.setAttribute('aria-haspopup', 'menu'); button.setAttribute('aria-expanded', 'false');
      button.addEventListener('contextmenu', openMenu);
      button.addEventListener('keydown', event => {
        if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey || event.key === 'ArrowDown' && event.altKey) openMenu(event);
      });
      status = document.createElement('span'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
      // Pointer activation leaves the page selection intact. Keyboard activation
      // uses the same saved field and never redirects to the widget or new focus.
      button.addEventListener('pointerdown', event => { if (event.isTrusted) event.preventDefault(); });
      button.addEventListener('click', event => {
        if (!event.isTrusted || !enabled) return;
        if (!session && recovery?.pending.length) { recoveryView?.review(); return; }
        if (session) {
          if (session.cancelRequested || state === 'error') return;
          void stopCapture(session);
          return;
        }
        startCapture(event);
      });
      shadow.append(style, button, status); document.documentElement.append(host);
    }
    stateUI(session ? state : 'idle');
  }
  function focus() {
    if (!enabled || session || recovery) return;
    if (!choices.length) { removeWidget(); return; }
    const element = active();
    if (element === host) return;
    if (editable(element)) widget(element); else removeWidget();
  }
  function disable() {
    enabled = false; disposed = true; choices = []; defaultId = null;
    const owner = session, previous = control; session = null; control = null;
    owner?.displays.clear();
    owner?.delivery?.dispose(); recovery?.dispose(); recovery = null; recoveryView?.remove(); recoveryView = null;
    observer?.disconnect(); observer = null; clearInterval(timer);
    cancelAnimationFrame(placementFrame); placementFrame = null;
    removeWidget();
    // Extension reload can invalidate messaging methods before disconnect is
    // delivered. Always remove the UI first, even in an invalidated context.
    void owner?.capture?.stop(false).catch(() => {});
    try { owner?.connection?.disconnect(); } catch {}
    try { previous?.disconnect(); } catch {}
  }
  function connect() {
    if (!disposed) { focus(); return; }
    disposed = false;
    const connection = control = chrome.runtime.connect({ name: 'web-voice-control' });
    connection.onDisconnect.addListener(() => { if (control === connection) disable(); });
    connection.onMessage.addListener(message => {
      if (control !== connection) return;
      if (message.type === 'disabled') { disable(); return; }
      if (message.type === 'enabled') {
        enabled = true; focus();
        observer = new MutationObserver(records => {
          if (!records.some(record => record.target !== host && record.target !== recoveryView && !host?.contains(record.target))) return;
          schedulePosition();
        });
        observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true,
          attributeFilter: ['disabled', 'readonly', 'hidden', 'type', 'contenteditable', 'autocomplete', 'name', 'aria-disabled', 'aria-readonly', 'class', 'style', 'open'] });
        // Recheck layout/target validity without scanning the page for obstacles.
        let ticks = 0;
        timer = setInterval(() => { schedulePosition(); if (++ticks % 20 === 0) send({ type: 'heartbeat' }); }, 1000);
      }
      if (message.type === 'graphs') {
        const changed = JSON.stringify(choices) !== JSON.stringify(message.graphs) || defaultId !== message.defaultId;
        choices = message.graphs; defaultId = message.defaultId;
        if (changed) { closeMenu(true); if (!session) focus(); }
      }
      if (message.type === 'pcm-ack' && session && message.capability === session.capability) session.capture.ack(message.sequence);
      if (message.type === 'floating-display' && session && message.capability === session.capability
          && !session.stopping && !session.cancelRequested && ['preparing', 'recording'].includes(state)
          && typeof message.nodeId === 'string' && (message.text === undefined || typeof message.text === 'string')) {
        session.displays.update(message.nodeId, message.text, message);
      }
      if (message.type === 'state' && session && message.capability === session.capability) {
        const owner = session;
        if (message.state === 'recording') {
          owner.notice = message.notice;
          void owner.capture.start().then(() => {
            if (session === owner && !owner.cancelRequested && !owner.stopping) stateUI('recording');
          }).catch(error => { if (session === owner) abort(error.message); });
        } else if (!owner.stopping && !owner.cancelRequested) {
          if (message.state === 'error' || message.state === 'stopping') void owner.capture.stop(false).catch(() => {});
          stateUI(message.state, message.error);
        }
      }
      if (message.type === 'ended') {
        if (!session || message.capability !== session.capability) return;
        session.displays.clear();
        void session.capture?.stop(false).catch(() => {});
        const delivery = session.delivery;
        session?.connection?.disconnect(); session = null;
        if (delivery.finishing && delivery.pending.length) { recovery = delivery; deliveryChanged(delivery); }
        else { delivery.dispose(); recoveryView?.remove(); recoveryView = null; }
        // Only active sessions stay bound to the original field. Reconcile
        // focus before offering another start, including hiding idle controls
        // when focus moved away from supported editors.
        if (!choices.length) removeWidget();
        else if (!message.error) focus();
        stateUI(message.error ? 'error' : 'idle', message.error || '');
        // Preserve actionable errors until next focus or explicit retry.
      }
    });
  }
  globalThis.localWebVoice = connect;
  function wakeOutput() {
    if (session && active() === session.element) void session.delivery.wake();
  }
  function listen() {
    listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    document.addEventListener('pointerdown', event => { if (menu && event.target !== host) closeMenu(); }, options);
    document.addEventListener('focusin', focus, options);
    document.addEventListener('focusout', () => queueMicrotask(focus), options);
    const wake = event => { if (event.isTrusted) wakeOutput(); };
    document.addEventListener('focusin', wake, options);
    document.addEventListener('compositionend', event => {
      // Chromium can mark compositionend as untrusted. Waking still requires
      // the original field to be focused, writable, and authorized.
      if (session && field(event.composedPath()[0]) === session.element) wakeOutput();
    }, options);
    window.addEventListener('focus', event => { if (event.target === window) wake(event); }, options);
    for (const event of ['scroll', 'resize']) window.addEventListener(event, () => { closeMenu(); schedulePosition(); }, options);
    window.addEventListener('blur', event => { if (event.target === window) closeMenu(); }, options);
    visualViewport?.addEventListener('resize', () => { closeMenu(); schedulePosition(); }, options);
    visualViewport?.addEventListener('scroll', () => { closeMenu(); schedulePosition(); }, options);

  }
  window.addEventListener('pagehide', () => { send({ type: 'cancel' }); disable(); listeners.abort(); });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    // Cached documents retain this script, but never retain a recording. A new
    // control connection rechecks current consent and website permission.
    listen(); connect();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[positionKey]) {
      ++positionRevision;
      microphonePosition = validPosition(changes[positionKey].newValue);
      schedulePosition();
    }
    if (area === 'local' && changes['web-voice-typing-v1'] && !(changes['web-voice-typing-v1'].newValue?.version === 1 && changes['web-voice-typing-v1'].newValue.enabled === true)) disable();
  });
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'web-voice-output') return;
    if (port.sender?.id !== chrome.runtime.id || port.sender.url?.split(/[?#]/)[0] !== chrome.runtime.getURL('extension/background.js')) { port.disconnect(); return; }
    const owner = session;
    if (!enabled || !owner || owner.connection) { port.disconnect(); return; }
    owner.connection = port;
    port.onDisconnect.addListener(() => {
      owner.outputDisconnected = true;
      if (session === owner && state !== 'stopping') abort('Output connection lost. Click the mic to retry.');
    });
    let outputChain = Promise.resolve();
    port.onMessage.addListener(message => {
      if (!Number.isSafeInteger(message.request)) return;
      const reply = result => { try { port.postMessage({ request: message.request, result }); } catch {} };
      // Authorization/protocol failures remain fatal; destination failures are
      // explicit delivery results and cannot cancel the microphone or ASR.
      if (!enabled || session !== owner || owner.cancelRequested || message.capability !== owner.capability) {
        try { port.postMessage({ request: message.request, error: 'Stale or unauthorized voice output.' }); } catch {}
        port.disconnect(); return;
      }
      if (message.action === 'output') { reply(true); return; }
      if (message.action !== 'stop' && (message.action !== 'append' || !Number.isSafeInteger(message.sequence) || message.sequence < 0 || typeof message.text !== 'string' || message.text.length > 100000)) {
        abort('Invalid voice output message.'); return;
      }
      outputChain = outputChain.then(async () => {
        if (session !== owner || owner.cancelRequested) return;
        try {
          if (message.action === 'stop') { await owner.delivery.finish(); reply(true); }
          else reply(await owner.delivery.append(message.sequence, message.text));
        } catch (error) { abort(error.message); }
      });
    });
  });
  listen(); connect();
})();

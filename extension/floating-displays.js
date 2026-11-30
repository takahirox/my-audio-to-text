// Shared by Live and the isolated page mic script. Each owner gets its own panels.
globalThis.LocalFloatingDisplays ??= class {
  panels = new Map();
  parent = document.documentElement;
  onResize = () => {
    for (const { text, place } of this.panels.values()) {
      if (text.textContent) place();
    }
  };

  constructor({ keepBelow } = {}) {
    this.keepBelow = keepBelow;
  }

  update(nodeId, text) {
    const panel = this.panels.get(nodeId);
    if (!panel) {
      if (text) {
        this.panels.set(nodeId, this.create(this.panels.size, text));
        if (this.panels.size === 1) window.addEventListener('resize', this.onResize);
      }
      return;
    }
    if (panel.text.textContent === text) return;
    const wasEmpty = !panel.text.textContent;
    panel.text.textContent = text;
    panel.text.scrollTop = 0;
    if (!panel.host.popover) panel.host.hidden = !text;
    else if (!text) panel.host.hidePopover();
    else if (!panel.host.matches(':popover-open')) panel.host.showPopover();
    if (text && wasEmpty) panel.place();
  }

  setParent(parent) {
    if (this.parent === parent) return;
    this.parent = parent;
    for (const { host, text } of this.panels.values()) {
      // Moving a popover closes it. Reopen visible panels at their existing coordinates.
      parent.append(host);
      if (host.popover && text.textContent) host.showPopover();
    }
  }

  clear() {
    window.removeEventListener('resize', this.onResize);
    for (const { host } of this.panels.values()) host.remove();
    this.panels.clear();
  }

  create(index, value) {
    const host = document.createElement('div');
    host.dataset.localFloatingDisplay = '';
    // Live can layer its controls above normal fixed panels. On websites,
    // use the top layer to escape the page's stacking contexts and transforms.
    if (!this.keepBelow) host.popover = 'manual';
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial !important; display: none !important; position: fixed !important;
        inset: var(--local-floating-top, 12px) auto auto var(--local-floating-left, 12px) !important;
        box-sizing: border-box !important; z-index: 1 !important;
        width: min(272px, calc((100vw - 36px) / 2)) !important; height: min(104px, 30vh) !important;
        overflow: hidden !important; color-scheme: light dark !important;
        font: 14px system-ui, sans-serif !important;
        color: #171a22 !important; color: light-dark(#171a22, #f6f7fa) !important;
        background: #fff !important; background: light-dark(#fff, #202833) !important;
        border: 1px solid #8d94a3 !important;
        border-radius: 8px !important; box-shadow: 0 2px 8px #161a2430 !important;
      }
      :host(:popover-open), :host(:not([popover], [hidden])) { display: flex !important; flex-direction: column !important; }
      @media (max-width: 359px) { :host([popover]) { width: calc(100vw - 24px) !important; } }
      @media (max-height: 300px) { :host { height: 20vh !important; } }
      .handle { flex: 0 0 18px; display: grid; place-items: center; cursor: move; touch-action: none; }
      .handle::after { content: ""; width: 30px; height: 3px; border-radius: 3px; background: #8d94a3; }
      p { margin: 0; padding: 2px 10px 8px; overflow: auto; overscroll-behavior: contain;
        white-space: pre-wrap; overflow-wrap: anywhere; }
    `;
    const handle = document.createElement('div');
    handle.className = 'handle';
    handle.title = 'Drag to move Floating Display';
    const text = document.createElement('p');
    text.dir = 'auto';
    text.tabIndex = -1;
    text.textContent = value;
    shadow.append(style, handle, text);
    // Prevent the pointer's default focus change inside the surface.
    host.addEventListener('mousedown', event => event.preventDefault());
    this.parent.append(host);
    if (host.popover) host.showPopover();
    const gap = 12;
    let draggedPosition;
    const place = (position = draggedPosition) => {
      const { width, height } = host.getBoundingClientRect();
      if (!position) {
        const columns = Math.max(1, Math.floor((innerWidth - gap) / (width + gap)));
        position = {
          x: innerWidth - (index % columns + 1) * (width + gap),
          y: innerHeight - (Math.floor(index / columns) + 1) * (height + gap),
        };
      }
      const top = (this.keepBelow?.getBoundingClientRect().bottom ?? 0) + gap;
      const left = Math.max(gap, Math.min(position.x, innerWidth - width - gap));
      const bottom = innerHeight - height - gap;
      const y = Math.max(gap, Math.min(Math.max(position.y, top), bottom));
      host.style.setProperty('--local-floating-left', `${left}px`);
      host.style.setProperty('--local-floating-top', `${y}px`);
      return { x: left, y };
    };
    place();
    let drag;
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0 || drag) return;
      const { left, top } = host.getBoundingClientRect();
      handle.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, x: event.clientX - left, y: event.clientY - top };
      event.preventDefault();
    });
    handle.addEventListener('pointermove', event => {
      if (drag?.id === event.pointerId) {
        draggedPosition = place({ x: event.clientX - drag.x, y: event.clientY - drag.y });
      }
    });
    handle.addEventListener('lostpointercapture', () => { drag = null; });
    return { host, text, place };
  }
};

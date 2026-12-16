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

  update(nodeId, text, size) {
    let panel = this.panels.get(nodeId);
    if (!panel) {
      if (!text) return;
      panel = this.create(this.panels.size);
      this.panels.set(nodeId, panel);
      if (this.panels.size === 1) window.addEventListener('resize', this.onResize);
    }
    panel.update(text, size);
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

  create(index) {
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
        width: var(--local-floating-width) !important; height: var(--local-floating-height, auto) !important;
        max-height: var(--local-floating-limit) !important;
        overflow: hidden !important; color-scheme: light dark !important;
        font: 14px system-ui, sans-serif !important;
        color: #171a22 !important; color: light-dark(#171a22, #f6f7fa) !important;
        background: #fff !important; background: light-dark(#fff, #202833) !important;
        border: 1px solid #8d94a3 !important;
        border-radius: 8px !important; box-shadow: 0 2px 8px #161a2430 !important;
      }
      :host(:popover-open), :host(:not([popover], [hidden])) { display: flex !important; flex-direction: column !important; }
      button { position: absolute; right: 1px; top: 1px; width: 26px; height: 24px; padding: 0;
        color: inherit; background: transparent; border: none; font: 20px/1 system-ui; cursor: pointer; }
      button:hover { background: #8d94a340; }
      .resize { position: absolute; bottom: 0; right: 0; width: 16px; height: 16px;
        cursor: nwse-resize; touch-action: none;
        background: repeating-linear-gradient(135deg, transparent 0 3px, #8d94a3 3px 5px);
        clip-path: polygon(100% 0, 100% 100%, 0 100%); }
      .resize.start { inset: 0 auto auto 0; transform: rotate(180deg); }
      .handle { flex: 0 0 26px; display: grid; place-items: center; cursor: move; touch-action: none; }
      .handle::after { content: ""; width: 30px; height: 3px; border-radius: 3px; background: #8d94a3; }
      p { margin: 0; padding: 2px 14px 8px; overflow: auto; overscroll-behavior: contain;
        white-space: pre-wrap; overflow-wrap: anywhere; }
    `;
    const handle = document.createElement('div');
    handle.className = 'handle';
    handle.title = 'Drag to move Floating Display';
    const text = document.createElement('p');
    text.dir = 'auto';
    text.tabIndex = -1;
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.title = 'Close Floating Display';
    close.setAttribute('aria-label', close.title);
    const resize = document.createElement('div');
    resize.className = 'resize';
    resize.title = 'Drag to resize Floating Display';
    // The default position leaves no room to grow toward the bottom right.
    const startResize = resize.cloneNode();
    startResize.classList.add('start');
    shadow.append(style, handle, close, text, resize, startResize);
    // Prevent the pointer's default focus change inside the surface.
    host.addEventListener('mousedown', event => event.preventDefault());
    this.parent.append(host);
    const gap = 12;
    let draggedPosition, preferredWidth, preferredHeight;
    const topLimit = () => Math.max(0, this.keepBelow?.getBoundingClientRect().bottom ?? 0) + gap;
    const place = (position = draggedPosition) => {
      const top = topLimit();
      const available = Math.max(0, innerHeight - top - gap);
      const defaultWidth = !this.keepBelow && innerWidth < 360 ? innerWidth - 2 * gap
        : Math.min(272, (innerWidth - 3 * gap) / 2);
      const width = Math.min(innerWidth - 2 * gap, Math.max(120, preferredWidth ?? defaultWidth));
      host.style.setProperty('--local-floating-width', width + 'px');
      host.style.setProperty('--local-floating-limit', available + 'px');
      if (preferredHeight !== undefined) {
        host.style.setProperty('--local-floating-height', Math.min(available, Math.max(60, preferredHeight)) + 'px');
      }
      const { height } = host.getBoundingClientRect();
      if (!position) {
        const columns = Math.max(1, Math.floor((innerWidth - gap) / (width + gap)));
        position = {
          x: innerWidth - (index % columns + 1) * (width + gap),
          y: innerHeight - (Math.floor(index / columns) + 1) * (height + gap),
        };
      }
      const x = Math.max(gap, Math.min(position.x, innerWidth - width - gap));
      const y = Math.max(top, Math.min(position.y, innerHeight - height - gap));
      host.style.setProperty('--local-floating-left', x + 'px');
      host.style.setProperty('--local-floating-top', y + 'px');
      return { x, y };
    };
    const update = (value, { width, height } = {}) => {
      if (value === text.textContent && width === undefined && height === undefined) return;
      if (Number.isFinite(width)) preferredWidth = width;
      if (Number.isFinite(height)) preferredHeight = height;
      if (value !== undefined && value !== text.textContent) {
        text.textContent = value;
        text.scrollTop = 0;
        if (!host.popover) host.hidden = !value;
        else if (!value) host.hidePopover();
        else if (!host.matches(':popover-open')) host.showPopover();
      }
      if (text.textContent) place();
    };
    close.addEventListener('click', () => update(''));
    let drag;
    for (const grip of [handle, resize, startResize]) {
      grip.addEventListener('pointerdown', event => {
        if (event.button !== 0 || drag) return;
        grip.setPointerCapture(event.pointerId);
        drag = { id: event.pointerId, x: event.clientX, y: event.clientY, box: host.getBoundingClientRect() };
        event.preventDefault();
      });
      grip.addEventListener('pointermove', event => {
        if (drag?.id !== event.pointerId) return;
        const { box } = drag;
        const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
        if (grip === handle) {
          draggedPosition = place({ x: box.x + dx, y: box.y + dy });
          return;
        }
        const start = grip === startResize;
        preferredWidth = Math.min(start ? box.right - gap : innerWidth - box.x - gap,
          Math.max(120, box.width + (start ? -dx : dx)));
        preferredHeight = Math.min(start ? box.bottom - topLimit() : innerHeight - box.y - gap,
          Math.max(60, box.height + (start ? -dy : dy)));
        draggedPosition = place(start ? { x: box.right - preferredWidth, y: box.bottom - preferredHeight } : box);
      });
      grip.addEventListener('lostpointercapture', () => { drag = null; });
    }
    return { host, text, place, update };
  }
};

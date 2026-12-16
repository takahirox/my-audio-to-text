// The main process authorizes focused TEXT delivery from Start through the Stop drain.
export class DesktopSession {
  constructor({ platform, target, run, onChange, onDisplay, onFloatingDisplay, onSelection, focusPollMs = 0 }) {
    Object.assign(this, { platform, target, run, onChange, onDisplay, onFloatingDisplay, onSelection, focusPollMs });
    this.state = { phase: 'idle', error: '', microphone: false };
  }

  update(patch) {
    this.state = { ...this.state, ...patch };
    this.onChange(this.state);
  }

  async start(plan) {
    if (this.current) return;
    const session = { id: crypto.randomUUID(), plan,
      ...(this.platform === 'darwin' ? { queue: Promise.resolve() } : { pending: [], pendingChars: 0, focusRevision: 0 }),
      admitted: false, displays: new Map() };
    this.current = session;
    this.update({ phase: 'preparing', error: '', waitingForInput: false, outputWarning: '', retainedText: '',
      microphone: false, displays: plan.displays, actions: plan.actions, id: session.id });
    try {
      if (plan.focused) await this.target.request('authorize', session.id);
      if (this.current !== session || this.state.phase !== 'preparing') return;
      session.admitted = true;
      await this.run('start', session.id, plan.graph);
      if (this.current === session && this.state.phase === 'preparing') {
        this.update({ phase: 'running' });
      }
    } catch (error) { await this.cancel(error.message, session.id); }
  }

  toggle() {
    if (this.state.phase === 'preparing') return this.cancel();
    if (this.state.phase === 'running') return this.stop();
  }

  async stop() {
    const session = this.current;
    if (!session || this.state.phase !== 'running') return;
    clearTimeout(session.focusPoll);
    this.update({ phase: 'stopping' });
    try {
      const selectionStopped = this.stopSelection(session);
      await this.run('stop', session.id);
      await selectionStopped;
      await (session.queue ?? session.drain);
      if (session.admitted && session.pending) await this.drainOutput(session);
      if (session.admitted) await this.finish(session, 'stopping');
    } catch (error) { await this.cancel(error.message, session.id); }
  }

  async cancel(error = '', id = this.current?.id) {
    const session = this.current;
    if (!session || session.id !== id || this.state.phase === 'canceling') return session?.canceling;
    const started = session.admitted;
    session.admitted = false;
    clearTimeout(session.focusPoll);
    if (session.pending) {
      for (const item of session.pending) {
        if (item !== session.dispatching) item.reject?.(Error('The voice typing session is no longer authorized.'));
      }
      session.pending.length = 0;
    }
    // Restore the last committed snapshot before publishing cancellation.
    // Cleanup and ordinary deliveries from the canceled runtime stay closed.
    for (const { node, port, committed, provisional } of session.displays.values()) {
      if (provisional) this.onDisplay({ node, port, item: committed });
    }
    this.update({ phase: 'canceling', error, waitingForInput: false });
    return session.canceling = (async () => {
      // Release authorization before waiting for renderer cleanup. A response
      // from an already dispatched OS mutation is never retried.
      const results = await Promise.allSettled([
        this.stopSelection(session),
        this.release(session),
        session.queue ?? session.drain,
        started ? this.run('cancel', session.id) : undefined,
      ]);
      await this.finish(session, 'canceling', error || results.find(result => result.status === 'rejected')?.reason?.message || '');
    })();
  }

  release(session) {
    return session.release ??= session.plan.focused ? this.target.request('release', session.id) : Promise.resolve();
  }

  observesSelection(session, id) {
    return session?.id === id && session?.admitted && session.plan.selectedText
      && ['preparing', 'running'].includes(this.state.phase);
  }

  async observeSelection(id) {
    const session = this.current;
    if (!this.observesSelection(session, id)) throw Error('The graph is no longer authorized to observe selection.');
    session.selectionSetup ??= this.target.request('observe-selection', id);
    await session.selectionSetup;
    if (session.selectionEnded) throw Error(session.selectionEnded);
    if (this.observesSelection(session, id)) return session.selectedText;
  }

  selection(id, text, error, warning) {
    const session = this.current;
    if (!this.observesSelection(session, id) || !session.selectionSetup || session.selectionEnded) return;
    if (typeof warning === 'string') {
      // Recoverable AX failures leave both observation and the snapshot intact.
      this.update({ selectionWarning: warning });
      return;
    }
    if (typeof error === 'string') {
      if (this.state.selectionWarning) this.update({ selectionWarning: '' });
      session.selectedText = undefined;
      session.selectionEnded = error;
    } else {
      if (typeof text !== 'string') return;
      session.selectedText = text;
    }
    this.onSelection?.({ id, text, error });
  }

  stopSelection(session) {
    session.selectedText = undefined;
    if (!session.selectionSetup) return Promise.resolve();
    // A detached provider is a source limitation, including during teardown.
    return session.selectionStopped ??= this.target.request('stop-selection', session.id).catch(() => {});
  }

  async finish(session, phase, error = '') {
    session.admitted = false;
    clearTimeout(session.focusPoll);
    await this.release(session).catch(failure => { error ||= failure.message; });
    if (this.current !== session || this.state.phase !== phase) return;
    this.current = null;
    const retainedText = phase === 'stopping' && session.pending ? session.pending.map(item => item.text).join('') : '';
    this.update({ phase: 'idle', error, waitingForInput: false, selectionWarning: '', retainedText, microphone: false, actions: [], id: null });
  }

  insert(id, text) {
    const session = this.current;
    if (!session?.admitted || session.id !== id || !session.plan.focused) {
      return Promise.reject(Error('The voice typing session is no longer authorized.'));
    }
    if (typeof text !== 'string' || text.length > 32768 || text.includes('\0') || !text.isWellFormed()) {
      return Promise.reject(Error('Focused output requires well-formed TEXT of up to 32,768 characters.'));
    }
    if (!text) return;
    if (session.queue) {
      // Serialize native Paste and clipboard cleanup. Each delivery gets one attempt.
      const pending = session.queue.then(() => {
        if (!session.admitted) throw Error('The voice typing session is no longer authorized.');
        return this.target.request('insert', id, text);
      });
      session.queue = pending.catch(error => { void this.cancel(error.message, id); });
      return pending;
    }
    if (session.pending.length >= 128 || session.pendingChars + text.length > 1000000) {
      this.outputWarning('Retained text is full. New text could not be retained.');
      return;
    }
    const item = { text };
    session.pending.push(item);
    session.pendingChars += text.length;
    if (this.state.waitingForInput) return;
    const accepted = new Promise((resolve, reject) => { Object.assign(item, { resolve, reject }); });
    void this.drainOutput(session);
    return accepted;
  }

  outputWarning(message) {
    if (this.state.outputWarning !== message) this.update({ outputWarning: message });
  }

  focusAvailable(id) {
    const session = this.current;
    if (!session?.admitted || session.id !== id || !session.pending?.length || this.state.phase === 'stopping') return;
    session.focusRevision++;
    void this.drainOutput(session);
  }

  drainOutput(session) {
    if (session.drain || !session.pending.length) return session.drain;
    clearTimeout(session.focusPoll);
    session.drain = Promise.resolve().then(async () => {
      try {
        while (session.admitted && session.pending.length) {
          const item = session.dispatching = session.pending[0], revision = session.focusRevision;
          const result = await this.target.request('insert', session.id, item.text, this.state.waitingForInput);
          session.dispatching = null;
          item.resolve?.();
          if (!session.admitted) return;
          if (result?.outcome === 'unavailable') {
            // Admission completes as soon as there is no destination. The
            // graph can keep processing while the session owns these chunks.
            for (const buffered of session.pending) {
              buffered.resolve?.();
              delete buffered.resolve;
              delete buffered.reject;
            }
            if (!this.state.waitingForInput) this.update({ waitingForInput: true });
            // Android can report a new connection while the old request is in flight.
            if (revision !== session.focusRevision) continue;
            if (this.focusPollMs && this.state.phase !== 'stopping') {
              session.focusPoll = setTimeout(() => this.focusAvailable(session.id), this.focusPollMs);
            }
            return;
          }
          session.pending.shift();
          session.pendingChars -= item.text.length;
          if (result?.outcome === 'ambiguous') this.outputWarning('An insertion could not be confirmed. Check the receiving field.');
        }
        if (session.admitted && this.state.waitingForInput) this.update({ waitingForInput: false });
      } catch (error) {
        session.dispatching?.reject?.(error);
        void this.cancel(error.message, session.id);
      }
      finally { session.drain = session.dispatching = null; }
    });
    return session.drain;
  }

  captureState(id, microphone, error) {
    const session = this.current;
    if (!session || session.id !== id || !(session.plan.microphone || session.plan.playback)) return;
    if (microphone && !session.admitted) return;
    const patch = { microphone, ...(session.admitted && error && { error }) };
    if (microphone !== this.state.microphone || patch.error) this.update(patch);
  }

  display(id, node, port, item, provisional) {
    const session = this.current;
    if (session?.id === id && session.admitted && session.plan.displays.some(display => display.id === node)) {
      const key = JSON.stringify([node, port]);
      const committed = provisional ? session.displays.get(key)?.committed ?? [] : item;
      session.displays.set(key, { node, port, committed, provisional });
      this.onDisplay({ node, port, item });
    }
  }

  floatingDisplay(id, nodeId, text, size = {}) {
    const session = this.current;
    if (!session?.admitted || session.id !== id || this.state.phase === 'stopping'
        || !session.plan.graph.nodes.some(node => node.id === nodeId && node.type === 'FloatingDisplay')) return;
    const update = { sessionId: id, nodeId, text };
    if (Number.isFinite(size?.width)) update.width = size.width;
    if (Number.isFinite(size?.height)) update.height = size.height;
    if (typeof text === 'string' || (text === undefined && (update.width !== undefined || update.height !== undefined))) {
      this.onFloatingDisplay(update);
    }
  }
}

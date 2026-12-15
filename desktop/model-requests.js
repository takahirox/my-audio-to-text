// The main process admits graph snapshots and file operations synchronously.
// Graphs keep their reservations through Worker teardown. Model keys describe
// the UI, but two voices can own the same canonical cache URL.
export class ModelRequests {
  operations = new Map();
  views = new Map();
  preparations = new Map();
  files = new Map();
  deferredInspections = new Set();

  constructor(catalog, activeGraphs, run, publish) {
    Object.assign(this, { catalog, activeGraphs, run, publish });
  }

  overlaps(key, other) {
    return this.catalog[key].some(file => this.catalog[other].some(peer => peer.url === file.url));
  }

  deleting(key) {
    for (const [other, operation] of this.operations) {
      if (operation.action === 'modelDelete' && this.overlaps(key, other)) return other;
    }
  }

  check(keys) {
    for (const key of keys) {
      const conflict = this.deleting(key);
      if (conflict) throw Error(`Wait for deletion of ${conflict} to finish, then retry.`);
    }
  }

  conflict(key) {
    for (const { name, controller } of this.activeGraphs()) {
      if (controller.current.plan.modelKeys.some(other => this.overlaps(key, other))) {
        return `Stop “${name}” before deleting files it uses.`;
      }
    }
    for (const [other] of this.operations) {
      if (this.overlaps(key, other)) return `Wait for the operation on ${other} to finish.`;
    }
    if (this.catalog[key].some(file => this.files.has(file.url))) return 'Wait for shared file preparation to finish.';
  }

  activity() {
    return Object.fromEntries(Object.keys(this.catalog).map(key => [key, {
      action: this.operations.get(key)?.action, deleting: this.deleting(key), conflict: this.conflict(key),
    }]));
  }

  update(key, value) {
    this.views.set(key, value);
    this.publish(key, value);
  }

  // A failed or canceled transfer only checked a prefix of the manifest.
  // Inspect the full cache without tying up Retry or delaying graph teardown.
  // A shared file may still be downloading for another voice, so refresh
  // affected views when the last overlapping preparation finishes.
  async refreshIncomplete(key, view) {
    let status;
    try { status = await this.run('modelStatus', key); }
    catch { return view; }
    if (status.state === 'Error') return view;
    const refreshed = { ...status, state: view.state, error: view.error };
    if (this.views.get(key) === view) this.update(key, refreshed);
    return refreshed;
  }

  // Reuse the normal status path so another overlapping operation can defer
  // the scan again, and newer preparation progress wins over a late result.
  refreshDeferred(key) {
    for (const other of this.deferredInspections) {
      if (this.overlaps(key, other)) void this.request('modelStatus', other);
    }
  }

  finishPreparation(key) {
    this.preparations.delete(key);
    this.refreshDeferred(key);
    for (const [other, view] of this.views) {
      if (!['Error', 'Canceled'].includes(view.state) || view.retry || !this.overlaps(key, other)) continue;
      if (this.catalog[other].some(file => this.files.has(file.url))) continue;
      const refresh = this.refreshIncomplete(other, view);
      const operation = this.operations.get(other);
      if (operation?.action === 'modelPrepare') operation.refresh = refresh;
    }
  }

  async request(action, key) {
    const current = this.operations.get(key);
    if (action === 'modelCancel') {
      if (current?.action === 'modelPrepare') current.controller.abort();
      return;
    }
    // A passive scan of a second voice can queue behind the first voice's
    // Web Lock. Keep Prepare available so it can subscribe to shared files.
    if (action === 'modelStatus' && (current || this.preparations.has(key))) return this.views.get(key);
    if (action === 'modelStatus' && (this.deleting(key) || this.catalog[key].some(file => this.files.has(file.url)))) {
      this.deferredInspections.add(key);
      return this.views.get(key) || { state: 'Unchecked' };
    }
    if (action === 'modelDelete') {
      const reason = this.conflict(key);
      if (reason) throw Error(reason);
    }
    this.check([key]);
    if (current) throw Error(`Wait for the operation on ${key} to finish.`);
    this.deferredInspections.delete(key);
    const operation = { action, controller: new AbortController() };
    this.operations.set(key, operation);
    let value, checking;
    try {
      if (action === 'modelPrepare') {
        value = await this.prepare(key, operation.controller.signal);
      } else {
        checking = { state: action === 'modelDelete' ? 'Deleting' : 'Checking' };
        this.update(key, checking);
        value = await this.run(action, key);
      }
    } catch (error) {
      value = { state: 'Error', error: error.message };
    } finally {
      this.operations.delete(key);
    }
    if (action === 'modelStatus' && this.views.get(key) !== checking) value = this.views.get(key);
    else if (action !== 'modelPrepare' && value.state === 'Error') value.retry = action;
    if (action === 'modelDelete') {
      for (const other of this.views.keys()) {
        if (other !== key && this.overlaps(key, other)) this.update(other, { state: 'Unchecked' });
      }
      this.refreshDeferred(key);
    }
    // A passive inspection or canceled Models subscription must not overwrite
    // newer progress from a graph still using the transfer.
    this.update(key, this.preparations.get(key)?.view || value);
    return operation.refresh || value;
  }

  prepare(key, signal, progress = () => {}) {
    signal.throwIfAborted();
    this.check([key]);
    this.deferredInspections.delete(key);
    let job = this.preparations.get(key);
    if (!job) {
      job = { listeners: new Set(), controller: new AbortController(), view: { state: 'Checking' } };
      this.preparations.set(key, job);
    }
    const publish = view => {
      if (this.preparations.get(key) !== job) return;
      job.view = view;
      this.update(key, view);
      for (const listener of job.listeners) listener.progress(view);
    };
    return new Promise(resolve => {
      const listener = { progress, finish(view) {
        signal.removeEventListener('abort', cancel);
        job.listeners.delete(listener);
        resolve(view);
      } };
      const cancel = () => {
        const view = { ...job.view, state: 'Canceled', error: 'Preparation canceled. Retry to finish downloading.' };
        listener.finish(view);
        if (!job.listeners.size) {
          job.controller.abort();
          this.update(key, view);
          this.finishPreparation(key);
        }
      };
      job.listeners.add(listener);
      signal.addEventListener('abort', cancel, { once: true });
      publish(job.view);
      if (job.listeners.size > 1) return;
      void this.prepareFiles(key, job.controller.signal, publish).then(view => {
        if (this.preparations.get(key) !== job) return;
        publish(view);
        for (const subscriber of job.listeners) subscriber.finish(view);
        this.finishPreparation(key);
      });
    });
  }

  async prepareFiles(key, signal, publish) {
    // Attach to every dependency before the first await, including files later
    // in a different voice's manifest. Start missing files in manifest order.
    const files = this.catalog[key];
    const entries = files.map(file => {
      let entry = this.files.get(file.url);
      if (!entry) {
        entry = { file, listeners: new Set(), controller: new AbortController() };
        this.files.set(file.url, entry);
      }
      return entry;
    });
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    let cachedBytes = 0, current;
    const progress = () => {
      if (signal.aborted || !current?.view) return;
      const { state, downloadedBytes } = current.view;
      if (state === 'Downloading') publish({ state, totalBytes, cachedBytes, downloadedBytes: cachedBytes + downloadedBytes });
    };
    const detach = () => {
      for (const entry of entries) {
        entry.listeners.delete(progress);
        if (entry.listeners.size || this.files.get(entry.file.url) !== entry) continue;
        this.files.delete(entry.file.url);
        entry.controller.abort();
      }
    };
    for (const entry of entries) entry.listeners.add(progress);
    signal.addEventListener('abort', detach, { once: true });
    try {
      for (current of entries) {
        signal.throwIfAborted();
        progress();
        current.result ??= this.startFile(key, current);
        const view = await current.result;
        signal.throwIfAborted();
        if (view.state !== 'Ready') return { ...view, totalBytes, cachedBytes, downloadedBytes: cachedBytes };
        cachedBytes += current.file.bytes;
      }
      return { state: 'Ready', totalBytes, cachedBytes, downloadedBytes: cachedBytes };
    } catch (error) {
      return { state: 'Error', error: error.message, totalBytes, cachedBytes, downloadedBytes: cachedBytes };
    } finally {
      signal.removeEventListener('abort', detach);
      detach();
    }
  }

  async startFile(key, entry) {
    return this.run('prepareFile', key, entry.file, entry.controller.signal, value => {
      entry.view = value;
      for (const listener of entry.listeners) listener();
    });
  }
}

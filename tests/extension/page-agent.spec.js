import { test, expect, chromium } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { build } from 'esbuild';

let browser, server, url, outputBundle;
test.beforeAll(async () => {
  outputBundle = (await build({ entryPoints: ['extension/page-output-node.js'], bundle: true, write: false, format: 'iife', globalName: 'OutputModule', define: { 'import.meta.url': '"http://127.0.0.1/unused-worker.js"' } })).outputFiles[0].text;
  server = createServer((req, res) => res.end('<!doctype html><title>Toolbar output fixture</title><input id="first" value="manual"><textarea id="second">notes</textarea><input id="secret" type="password">'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ channel: 'chromium', headless: true });
});
test.afterAll(async () => { await browser?.close(); await new Promise(resolve => server?.close(resolve)); });

async function fixture() {
  const page = await browser.newPage(); await page.goto(url);
  // Exercise the actual page-agent command handler and editing primitives.
  // Only the authorized extension port is substituted; DOM events are real.
  await page.evaluate(() => {
    let connect, receive, request = 0;
    const replies = new Map();
    window.chrome = { runtime: { id: 'fixture', onConnect: { addListener(listener) { connect = listener; } } } };
    window.connectOutput = () => connect({
      name: 'local-page-target', sender: { id: 'fixture' },
      onDisconnect: { addListener(listener) { window.disconnectOutput = listener; } },
      onMessage: { addListener(listener) { receive = listener; } },
      postMessage(message) {
        if (message.event) { window.outputEvent?.(message); return; }
        const { resolve, reject } = replies.get(message.request); replies.delete(message.request);
        if (message.error) reject(Error(message.error)); else resolve(message.result);
      },
    });
    window.command = (action, data = {}) => new Promise((resolve, reject) => {
      const id = ++request; replies.set(id, { resolve, reject }); receive({ ...data, action, request: id });
    });
  });
  for (const file of ['text-insertion.js', 'page-agent.js']) await page.addScriptTag({ content: await readFile(`extension/${file}`, 'utf8') });
  await page.evaluate(async () => { connectOutput(); await command('output'); });
  return page;
}
const append = (page, sequence, text) => page.evaluate(({ sequence, text }) => command('append', { sequence, text }), { sequence, text });

async function recovery(page, label) {
  // Closed shadow roots keep page scripts out of recovery controls. CDP only
  // locates their rendered bounds; actions still use trusted browser input.
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const find = node => node.attributes?.includes('data-local-text-recovery') ? node : [...node.children || [], ...node.shadowRoots || []].map(find).find(Boolean);
    const host = find(root);
    const { object } = await cdp.send('DOM.resolveNode', { nodeId: host.shadowRoots[0].nodeId });
    const { result } = await cdp.send('Runtime.callFunctionOn', {
      objectId: object.objectId, returnByValue: true,
      functionDeclaration: `function(label) {
        const button = [...this.querySelectorAll('button')].find(button => button.textContent === label);
        const rect = button?.getBoundingClientRect();
        return { text: this.querySelector('textarea').value, status: this.querySelector('[role=status]').textContent,
          retryHidden: this.querySelector('button').hidden, retryDisabled: this.querySelector('button').disabled,
          point: rect && { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } };
      }`, arguments: [{ value: label }],
    });
    if (label) await page.mouse.click(result.value.point.x, result.value.point.y);
    return result.value;
  } finally { await cdp.detach(); }
}

for (const replace of [true, false]) test(`programmatic focus ${replace ? 'after replacement' : 'on another field'} cannot redirect successful toolbar delivery`, async () => {
  const page = await fixture();
  try {
    await page.locator('#first').click();
    expect(await append(page, 0, ' one')).toMatchObject({ inserted: true });
    await page.evaluate(replace => {
      const original = document.querySelector('#first');
      if (replace) { const replacement = original.cloneNode(true); replacement.value = 'replacement'; original.replaceWith(replacement); replacement.focus(); }
      else document.querySelector('#second').focus();
    }, replace);
    expect(await append(page, 1, ' two')).toMatchObject({ outcome: 'not-inserted' });
    expect(await append(page, 2, ' three')).toMatchObject({ outcome: 'not-inserted' });
    expect(await append(page, 1, ' two')).toEqual({ duplicate: true });
    await expect(page.locator('#first')).toHaveValue(replace ? 'replacement' : 'manual one');
    await expect(page.locator('#second')).toHaveValue('notes');
    await recovery(page, 'Review text'); expect((await recovery(page)).text).toBe(' two three');
    await page.locator(replace ? '#first' : '#second').click();
    await expect(page.locator(replace ? '#first' : '#second')).toHaveValue((replace ? 'replacement' : 'notes') + ' two three');
    await expect(page.locator('[data-local-text-recovery]')).toHaveCount(0);
  } finally { await page.close(); }
});

test('deliberate pointer and keyboard field selections still route later successful segments', async () => {
  const page = await fixture();
  try {
    await page.locator('#first').click(); expect(await append(page, 0, ' one')).toMatchObject({ inserted: true });
    await page.locator('#second').click(); expect(await append(page, 1, ' two')).toMatchObject({ inserted: true });
    await page.keyboard.press('Shift+Tab'); expect(await append(page, 2, ' three')).toMatchObject({ inserted: true });
    await expect(page.locator('#first')).toHaveValue('manual one three');
    await expect(page.locator('#second')).toHaveValue('notes two');
  } finally { await page.close(); }
});

test('a trusted Add comment click drains buffered toolbar text into the new editor', async () => {
  const page = await fixture();
  const editor = page.locator('#comment');
  const addComment = page.getByRole('button', { name: 'Add comment' });
  try {
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.textContent = 'Add comment';
      button.addEventListener('click', () => {
        let comment = document.querySelector('#comment');
        if (!comment) {
          comment = document.createElement('textarea');
          comment.id = 'comment';
          document.body.append(comment);
        }
        comment.focus();
      });
      document.body.append(button);
    });
    await page.locator('#first').click();
    expect(await append(page, 0, ' A')).toMatchObject({ inserted: true });
    await page.locator('#secret').click();
    expect(await append(page, 1, 'B')).toMatchObject({ outcome: 'not-inserted' });
    await expect(page.locator('[data-local-text-recovery]')).toBeVisible();
    await addComment.evaluate(button => button.click());
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue('');
    await expect(page.locator('[data-local-text-recovery]')).toBeVisible();
    await editor.evaluate(element => element.remove());
    await addComment.click();
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue('B');
    await expect(page.locator('[data-local-text-recovery]')).toHaveCount(0);
    await expect(page.locator('#first')).toHaveValue('manual A');
  } finally { await page.close(); }
});

test('a trusted label click drains buffered toolbar text into its associated field', async () => {
  const page = await fixture();
  const second = page.locator('#second');
  try {
    await page.evaluate(() => {
      const label = document.createElement('label'), caption = document.createElement('span');
      label.htmlFor = 'second'; caption.textContent = 'Notes field';
      label.append(caption); document.querySelector('#second').before(label);
    });
    await page.locator('#first').click();
    expect(await append(page, 0, ' A')).toMatchObject({ inserted: true });
    await page.locator('label').evaluate(label => label.click());
    await expect(second).toBeFocused();
    expect(await append(page, 1, ' B')).toMatchObject({ outcome: 'not-inserted' });
    expect(await append(page, 2, ' C')).toMatchObject({ outcome: 'not-inserted' });
    await expect(second).toHaveValue('notes');
    await page.locator('#secret').click();
    await page.locator('label span').click();
    await expect(second).toBeFocused();
    await expect(second).toHaveValue('notes B C');
    await expect(page.locator('[data-local-text-recovery]')).toHaveCount(0);
  } finally { await page.close(); }
});

test('IME commit drains buffered toolbar text in the still-focused field', async () => {
  const page = await fixture();
  const cdp = await page.context().newCDPSession(page);
  const first = page.locator('#first');
  try {
    await first.click();
    expect(await append(page, 0, ' A')).toMatchObject({ inserted: true });
    await cdp.send('Input.imeSetComposition', { text: 'あ', selectionStart: 1, selectionEnd: 1 });
    expect(await append(page, 1, ' B')).toMatchObject({ outcome: 'not-inserted', skipped: expect.stringContaining('composing') });
    await append(page, 2, ' C');
    await expect(first).toHaveValue('manual Aあ');
    await cdp.send('Input.insertText', { text: 'あ' });
    await expect(first).toBeFocused();
    await expect(first).toHaveValue('manual Aあ B C');
    await expect(page.locator('[data-local-text-recovery]')).toHaveCount(0);
  } finally { await cdp.detach(); await page.close(); }
});

for (const sameField of [true, false]) test(`making the ${sameField ? 'original' : 'newly selected'} toolbar field writable drains queued text without another focus or TEXT event`, async () => {
  const page = await fixture();
  const first = page.locator('#first');
  const target = sameField ? first : page.locator('#second');
  const initial = sameField ? 'manual A' : 'notes';
  try {
    await first.click();
    expect(await append(page, 0, ' A')).toMatchObject({ inserted: true });
    await target.evaluate(element => { element.readOnly = true; });
    if (!sameField) await target.click();
    await expect(target).toBeFocused();
    await target.evaluate(() => {
      window.states = [];
      window.outputEvent = event => states.push(event.waiting);
      window.focusChanges = 0;
      document.addEventListener('focusin', () => { focusChanges++; });
    });
    expect(await append(page, 1, ' B')).toMatchObject({ outcome: 'not-inserted' });
    expect(await append(page, 2, ' C')).toMatchObject({ outcome: 'not-inserted' });
    await expect(target).toHaveValue(initial);
    await expect(page.locator('[data-local-text-recovery]')).toBeVisible();
    await target.evaluate(element => { element.readOnly = false; });
    await expect(target).toHaveValue(initial + ' B C');
    await expect(target).toBeFocused();
    await expect(page.locator('[data-local-text-recovery]')).toHaveCount(0);
    expect(await page.evaluate(() => ({ focusChanges, states }))).toEqual({ focusChanges: 0, states: [true, false] });
    expect(await append(page, 3, ' D')).toMatchObject({ inserted: true });
    await expect(target).toHaveValue(initial + ' B C D');
    if (!sameField) await expect(first).toHaveValue('manual A');
  } finally { await page.close(); }
});

for (const keyboard of [false, true]) test(`initial targetless text drains in order on ${keyboard ? 'keyboard' : 'pointer'} focus`, async () => {
  const page = await fixture();
  try {
    expect(await append(page, 0, ' one')).toMatchObject({ outcome: 'not-inserted' });
    await expect(page.locator('[data-local-text-recovery]')).toBeVisible();
    expect(await append(page, 1, ' two')).toMatchObject({ outcome: 'not-inserted' });
    expect(await append(page, 0, ' one')).toEqual({ duplicate: true });
    await expect(page.locator('#second')).toHaveValue('notes');
    await recovery(page, 'Review text'); expect((await recovery(page)).text).toBe(' one two');
    // Unsupported targets cannot authorize recovery or consume the queue.
    await page.locator('#secret').click();
    expect((await recovery(page)).text).toBe(' one two');
    await expect(page.locator('#secret')).toHaveValue('');
    if (keyboard) await page.keyboard.press('Shift+Tab');
    else await page.locator('#second').click();
    await expect(page.locator('#second')).toHaveValue('notes one two');
    await expect(page.locator('[data-local-text-recovery]')).toHaveCount(0);
    expect(await append(page, 1, ' two')).toEqual({ duplicate: true });
    expect(await append(page, 2, ' three')).toMatchObject({ inserted: true });
    await expect(page.locator('#second')).toHaveValue('notes one two three');
  } finally { await page.close(); }
});

test('actual toolbar Stop keeps bounded text available only for manual recovery', async () => {
  const page = await fixture();
  try {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.addScriptTag({ content: outputBundle });
    await page.evaluate(async () => {
      window.states = []; window.outputDisconnects = 0; window.context = { signal: new AbortController().signal };
      window.node = new OutputModule.FocusedInputTextOutputNode({
        target: { tabId: 42, documentId: 'fixture', label: 'Fixture' }, onState: (...state) => states.push(state),
        connectionFactory: (_, onEvent) => { window.outputEvent = onEvent; return { request: command, close() { outputDisconnects++; disconnectOutput(); } }; },
      });
      await node.start(context);
      for (let sequence = 0; sequence < 128; sequence++) await node.receive('text', 'x', context);
      await node.receive('text', 'overflow', context);
    });
    expect(await page.evaluate(() => ({ failed: !!node.failed, closed: outputDisconnects, state: states.at(-1) }))).toMatchObject({
      failed: false, closed: 0, state: [expect.stringContaining('capacity reached'), false, 'warning'],
    });
    await recovery(page, 'Review text'); expect((await recovery(page)).text).toBe('x'.repeat(128));
    await recovery(page, 'Copy for review');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('x'.repeat(128));
    await page.evaluate(() => node.stop());
    expect(await page.evaluate(() => outputDisconnects)).toBe(1);
    await expect(page.locator('[data-local-text-recovery]')).toBeVisible();
    await page.locator('#first').click();
    expect((await recovery(page)).retryHidden).toBe(true);
    await expect(page.locator('#first')).toHaveValue('manual');
    expect((await recovery(page)).text).toBe('x'.repeat(128));
    await page.locator('#first').click(); await page.evaluate(() => { connectOutput(); return command('output'); });
    expect(await append(page, 0, ' fresh')).toMatchObject({ inserted: true });
    await expect(page.locator('#first')).toHaveValue('manual fresh');
    await page.evaluate(() => disconnectOutput());
    await expect(page.locator('[data-local-text-recovery]')).toHaveCount(0);
  } finally { await page.close(); }
});

test('incoming toolbar output is acknowledged during a focus drain longer than the real RPC timeout', async () => {
  const page = await fixture();
  const segments = Array.from({ length: 100 }, (_, index) => ` [${index}]`);
  const incoming = ' incoming';
  try {
    await page.addScriptTag({ content: outputBundle });
    await page.evaluate(async segments => {
      window.states = []; window.outputDisconnects = 0; window.context = { signal: new AbortController().signal };
      // Substitute only the Chrome port transport. The real PageConnection
      // retains its 10-second deadline, talking to the actual page agent.
      chrome.tabs = { connect() {
        let reply;
        return {
          onMessage: { addListener(listener) { reply = listener; } },
          onDisconnect: { addListener() {} },
          postMessage(message) {
            command(message.action, message).then(
              result => reply({ request: message.request, result }),
              error => reply({ request: message.request, error: error.message }),
            );
          },
          disconnect() { outputDisconnects++; disconnectOutput(); },
        };
      } };
      window.node = new OutputModule.FocusedInputTextOutputNode({
        target: { tabId: 42, documentId: 'fixture', label: 'Fixture' }, onState: (...state) => states.push(state),
      });
      await node.start(context);
      for (const text of segments) await node.receive('text', text, context);
      window.retryStarted = 0; window.retryAttempts = 0;
      const first = document.querySelector('#first');
      first.maxLength = first.value.length + segments.slice(0, -1).join('').length;
      first.addEventListener('beforeinput', () => {
        retryStarted ||= performance.now(); retryAttempts++;
      });
    }, segments);
    await page.locator('#first').click();
    await expect.poll(() => page.evaluate(() => retryAttempts)).toBeGreaterThan(0);
    const receipt = await page.evaluate(async text => {
      const started = performance.now();
      await node.receive('text', text, context);
      return { elapsed: performance.now() - started, attempts: retryAttempts, failed: !!node.failed, closed: outputDisconnects };
    }, incoming);
    expect(receipt).toMatchObject({ failed: false, closed: 0 });
    expect(receipt.elapsed).toBeLessThan(2000);
    expect(receipt.attempts).toBeLessThan(100);
    await expect.poll(() => page.evaluate(() => retryAttempts), { timeout: 20000 }).toBe(99);
    await expect(page.locator('#first')).toHaveValue('manual' + segments.slice(0, -1).join(''));
    await expect.poll(async () => (await recovery(page)).status).toContain('Waiting for an input field');
    expect(await page.evaluate(() => performance.now() - retryStarted)).toBeGreaterThan(10000);
    expect(await page.evaluate(() => ({ failed: !!node.failed, closed: outputDisconnects, attempts: retryAttempts })))
      .toEqual({ failed: false, closed: 0, attempts: 99 });
    await recovery(page, 'Review text'); expect((await recovery(page)).text).toBe(segments.at(-1) + incoming);
    expect(await append(page, 100, incoming)).toEqual({ duplicate: true });
    await page.locator('#first').evaluate(element => element.removeAttribute('maxlength'));
    await page.locator('#first').click(); await recovery(page, 'Retry in original field');
    await expect(page.locator('#first')).toHaveValue('manual' + segments.join('') + incoming);
    await expect(page.locator('[data-local-text-recovery]')).toHaveCount(0);
    await page.evaluate(() => node.receive('text', ' next', context));
    await expect(page.locator('#first')).toHaveValue('manual' + segments.join('') + incoming + ' next');
    await page.evaluate(() => node.stop());
  } finally { await page.close(); }
});

test('targetless recovery remains visible and usable on a long page', async () => {
  const page = await fixture();
  try {
    await page.evaluate(() => { document.body.style.minHeight = '3000px'; });
    expect(await append(page, 0, 'retained')).toMatchObject({ outcome: 'not-inserted' });
    const bounds = await page.locator('[data-local-text-recovery]').boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0); expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(page.viewportSize().width);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(page.viewportSize().height);
    await recovery(page, 'Review text'); expect((await recovery(page)).text).toBe('retained');
    expect(await page.evaluate(() => scrollY)).toBe(0);
  } finally { await page.close(); }
});

test('toolbar focus changes interrupt a drain and send only its remaining text to the next field', async () => {
  const page = await fixture();
  try {
    await page.locator('#first').click();
    await append(page, 0, ' A');
    await page.locator('#secret').click();
    await append(page, 1, ' B');
    await append(page, 2, ' C');
    await page.evaluate(() => document.querySelector('#second').addEventListener('input', () => {
      document.querySelector('#secret').focus();
    }, { once: true }));
    await page.locator('#second').click();
    await expect(page.locator('#second')).toHaveValue('notes B');
    await expect(page.locator('#secret')).toBeFocused();
    await page.locator('#first').click();
    await expect(page.locator('#first')).toHaveValue('manual A C');
    await expect(page.locator('[data-local-text-recovery]')).toHaveCount(0);
    expect(await append(page, 3, ' D')).toMatchObject({ inserted: true });
    await expect(page.locator('#first')).toHaveValue('manual A C D');
  } finally { await page.close(); }
});

test('toolbar Stop retains a deferred paste for review after a single dispatch', async () => {
  const page = await fixture();
  try {
    await page.evaluate(() => {
      const editor = document.createElement('div');
      editor.id = 'deferred'; editor.contentEditable = 'true'; editor.dataset.lexicalEditor = 'true';
      editor.style.whiteSpace = 'pre-wrap'; editor.textContent = 'notes';
      document.body.append(editor);
      window.deferredPastes = [];
      editor.addEventListener('paste', event => {
        event.preventDefault();
        const text = event.clipboardData.getData('text/plain');
        deferredPastes.push(() => { editor.textContent += text; });
      });
    });
    const editor = page.locator('#deferred');
    await editor.click();
    await page.keyboard.press('End');
    const result = await append(page, 0, '\nvoice');
    await expect(editor).toHaveText('notes');
    await page.evaluate(() => command('stop'));
    expect(await page.evaluate(() => deferredPastes.length)).toBe(1);
    expect(result).toMatchObject({ outcome: 'ambiguous' });
    expect((await recovery(page)).status).toContain('Insertion uncertain');
    await recovery(page, 'Review text');
    expect((await recovery(page)).text).toBe('\nvoice');
    await page.evaluate(() => { for (const paste of deferredPastes) paste(); });
    expect(await editor.textContent()).toBe('notes\nvoice');
  } finally { await page.close(); }
});

for (const cancel of [true, false]) test(`an ${cancel ? 'explicitly canceled' : 'uncanceled'} beforeinput that edits later is never replayed into a second toolbar field`, async () => {
  const page = await fixture();
  const first = page.locator('#first'), second = page.locator('#second');
  try {
    await first.click();
    await first.evaluate((element, cancel) => {
      const deferred = new Promise(resolve => { window.releaseEdit = resolve; });
      element.addEventListener('beforeinput', async event => {
        if (cancel) event.preventDefault();
        const text = event.data;
        document.querySelector('#second').focus();
        await deferred;
        element.value += text;
      }, { once: true });
    }, cancel);
    const result = await append(page, 0, ' deferred');
    await expect(first).toHaveValue('manual');
    await second.click();
    // Serialize behind the focus wakeup before checking for a duplicate.
    await page.evaluate(() => command('stop'));
    await page.evaluate(() => releaseEdit());
    await expect(first).toHaveValue('manual deferred');
    await expect(second).toHaveValue('notes');
    expect(result).toMatchObject({ outcome: 'ambiguous' });
    expect((await recovery(page)).status).toContain('Insertion uncertain');
    await recovery(page, 'Review text');
    expect((await recovery(page)).text).toBe(' deferred');
  } finally { await page.close(); }
});

test('toolbar focus wakeups never replay ambiguous edits and disconnect discards the queue', async () => {
  const page = await fixture();
  try {
    await page.locator('#first').click();
    await page.evaluate(() => document.querySelector('#first').addEventListener('input', event => {
      event.target.value = 'reconciled';
    }, { once: true }));
    expect(await append(page, 0, ' uncertain')).toMatchObject({ outcome: 'ambiguous' });
    await page.locator('#secret').click();
    expect(await append(page, 1, ' pending')).toMatchObject({ outcome: 'not-inserted' });
    await page.locator('#second').click();
    await expect(page.locator('#second')).toHaveValue('notes pending');
    await expect.poll(async () => (await recovery(page)).retryDisabled).toBe(true);
    await recovery(page, 'Review text');
    expect((await recovery(page)).text).toBe(' uncertain');
    await page.evaluate(() => disconnectOutput());
    await expect(page.locator('[data-local-text-recovery]')).toHaveCount(0);
    await page.locator('#first').click();
    await expect(page.locator('#first')).toHaveValue('reconciled');
    await page.evaluate(() => { connectOutput(); return command('output'); });
    await append(page, 0, ' fresh');
    await expect(page.locator('#first')).toHaveValue('reconciled fresh');
  } finally { await page.close(); }
});

for (const stop of [false, true]) test(`toolbar ${stop ? 'Stop' : 'focus'} drains known text after an interrupted buffered edit`, async () => {
  const page = await fixture();
  const first = page.locator('#first'), second = page.locator('#second'), secret = page.locator('#secret');
  try {
    await page.evaluate(() => { window.outputEvent = event => { window.waiting = event.waiting; }; });
    await first.click();
    expect(await append(page, 0, ' A')).toMatchObject({ inserted: true });
    await secret.click();
    expect(await append(page, 1, ' B')).toMatchObject({ outcome: 'not-inserted' });
    expect(await append(page, 2, ' C')).toMatchObject({ outcome: 'not-inserted' });
    expect(await append(page, 3, ' D')).toMatchObject({ outcome: 'not-inserted' });
    await first.evaluate(element => {
      element.addEventListener('beforeinput', () => document.querySelector('#secret').focus(), { once: true });
    });
    await first.click();
    await expect.poll(async () => (await recovery(page)).status).toContain('Insertion uncertain');
    await expect(secret).toBeFocused();
    await expect(secret).toHaveValue('');
    await expect(first).toHaveValue('manual A');

    if (stop) await second.evaluate(element => { element.readOnly = true; });
    await second.click();
    if (stop) {
      await second.evaluate(element => {
        element.readOnly = false;
        return command('stop');
      });
    }
    await expect(second).toHaveValue('notes C D');
    await expect.poll(() => page.evaluate(() => waiting)).toBe(false);
    if (!stop) {
      expect(await append(page, 4, ' E')).toMatchObject({ inserted: true });
      await expect(second).toHaveValue('notes C D E');
    }
    await recovery(page, 'Review text');
    expect(await recovery(page)).toMatchObject({ text: ' B', retryHidden: stop, retryDisabled: true });
  } finally { await page.close(); }
});

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PlaybackCapture } from '../desktop/playback-capture.js';
import { createPlaybackNodes } from '../desktop/playback-source.js';
import { NODE_TYPES } from '../extension/graph.js';
import { MONO_16KHZ_PCM } from '../web/transcription-nodes.js';

async function helper(t, body) {
  const folder = await mkdtemp(join(tmpdir(), 'playback-capture-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const executable = join(folder, 'playback-audio');
  await writeFile(executable, '#!/bin/sh\n' + body, { mode: 0o700 });
  return executable;
}

test('desktop capture reads fragmented float32 PCM and reports native revocation', async t => {
  const executable = await helper(t, `
printf 'REA' >&2
printf 'DY\\n' >&2
sleep 0.05
printf '\\000'
sleep 0.05
printf '\\000\\000\\077\\000\\000\\000\\277'
printf 'The default output disappeared.\\n' >&2
`);
  const frames = [];
  const failure = Promise.withResolvers();
  const source = new PlaybackCapture(executable, (id, pcm) => {
    assert.equal(id, 'run');
    frames.push(...pcm);
    source.acknowledge(id);
  }, failure.resolve);
  await source.start('run');
  assert.equal(await failure.promise, 'run');
  assert.deepEqual(frames, [.5, -.5]);
  await source.stop('run');
});

test('desktop capture surfaces denial and cancel interrupts pending authorization', async t => {
  const denied = new PlaybackCapture(await helper(t, "printf 'Screen recording access denied.\\n' >&2; exit 1"), assert.fail, assert.fail);
  await assert.rejects(denied.start('denied'), /Screen recording access denied/);
  const waiting = new PlaybackCapture(await helper(t, 'read input'), assert.fail, assert.fail);
  const started = waiting.start('pending');
  const canceled = assert.rejects(started, /start canceled/);
  await waiting.stop('pending');
  await canceled;
});

test('native Playback Audio Nodes share one feed, isolate their frames and release it on last stop', async () => {
  const events = [];
  let deliver;
  const create = createPlaybackNodes({
    async playbackStart(id) { events.push(['start', id]); },
    async playbackStop(id) { events.push(['stop', id]); },
    onPlaybackAudio(callback) {
      deliver = callback;
      return () => events.push('unsubscribe');
    },
  }, 'graph');
  const first = create(value => events.push(['first', value]));
  const second = create(value => events.push(['second', value]));
  assert.deepEqual(first.inputs, NODE_TYPES.PlaybackAudio.inputs);
  assert.equal(first.outputs.audio, MONO_16KHZ_PCM);
  const signal = new AbortController().signal;
  const heard = [];
  await first.start({ signal, fail: assert.fail, emit(_port, frame) { frame[0] = 0; } });
  await second.start({ signal, fail: assert.fail, emit(port, frame) { heard.push([port, [...frame]]); } });
  deliver('old-graph', new Float32Array([9]));
  deliver('graph', new Float32Array([.25]));
  await first.stop();
  deliver('graph', new Float32Array([-.25]));
  await second.dispose();
  deliver('graph', new Float32Array([9]));
  assert.deepEqual(heard, [['audio', [.25]], ['audio', [-.25]]]);
  assert.deepEqual(events, [['start', 'graph'], ['first', true], ['second', true], ['first', false],
    ['second', false], 'unsubscribe', ['stop', 'graph']]);
});

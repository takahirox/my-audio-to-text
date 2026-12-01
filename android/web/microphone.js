import { BrowserTabAudioNode } from '../web/transcription-nodes.js';
import { native, onNative } from './native.js';

export function decodePcm16(base64) {
  const bytes = atob(base64), pcm = new Float32Array(bytes.length / 2);
  for (let i = 0; i < pcm.length; i++) {
    // AudioRecord short samples travel in little-endian signed PCM16.
    const signed = (bytes.charCodeAt(i * 2 + 1) << 24 >> 16) | bytes.charCodeAt(i * 2);
    pcm[i] = signed / 32768;
  }
  return pcm;
}

const subscribers = new Map();
onNative('pcm', ([id, bytes]) => {
  const listeners = subscribers.get(id);
  if (!listeners?.size) return;
  const frame = decodePcm16(bytes);
  for (const publish of listeners) publish(frame.slice());
});

export function androidMicrophone(id, failure, state) {
  return new BrowserTabAudioNode({
    onEnded: () => failure('The Android microphone disconnected. Check microphone access and try again.'),
    sourceFactory(publish) {
      return {
        start() {
          if (!subscribers.has(id)) subscribers.set(id, new Set());
          subscribers.get(id).add(publish);
          state(true);
        },
        stop() {
          const listeners = subscribers.get(id);
          if (!listeners?.delete(publish)) return;
          state(false);
          if (!listeners.size) {
            subscribers.delete(id);
            return native('micStop', id);
          }
        },
      };
    },
  });
}

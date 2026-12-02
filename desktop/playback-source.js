import { BrowserAudioNode } from '../web/transcription-nodes.js';

// One native feed per execution. Each graph Node owns its subscription.
export function createPlaybackNodes(host, id) {
  const listeners = new Set();
  let started, unsubscribe;
  return state => new BrowserAudioNode({
    sourceFactory(publish) {
      return {
        async start() {
          listeners.add(publish);
          if (!started) {
            unsubscribe = host.onPlaybackAudio((session, frame) => {
              if (session !== id) return;
              for (const listener of listeners) listener(frame.slice());
            });
            started = host.playbackStart(id);
          }
          await started;
          if (listeners.has(publish)) state(true);
        },
        stop() {
          if (!listeners.delete(publish)) return;
          state(false);
          if (!listeners.size) {
            unsubscribe?.();
            return host.playbackStop(id);
          }
        },
      };
    },
  });
}

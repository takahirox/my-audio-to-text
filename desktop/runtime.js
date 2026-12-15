import { Microphone } from '../web/audio.js';
import { BrowserTabAudioNode } from '../web/transcription-nodes.js';
import { createGraphRuntime } from './graph-runtime.js';

class DesktopMicrophoneNode extends BrowserTabAudioNode {
  constructor(fail, onCaptureChange) {
    super({
      onEnded: () => fail('The system microphone disconnected. Check the default input and start again.'),
      sourceFactory: (onAudio, ended) => new Microphone(onAudio, ended, onCaptureChange),
    });
  }

  async start(context) {
    if (this.disposed) return;
    try { await super.start(context); }
    catch (error) {
      if (this.disposed) return;
      throw Error(`Microphone unavailable: ${error.message}. Check the system microphone permission and default input, then retry.`);
    }
  }

  stop() {
    if (this.disposed) return this.releasing;
    return super.stop();
  }

  async dispose() {
    return this.releasing ??= super.dispose();
  }
}

const host = window.runtimeHost;
const commands = createGraphRuntime(host, {
  assetsPreparedByHost: true,
  createMicrophone: (_id, fail, onCaptureChange) => new DesktopMicrophoneNode(fail, onCaptureChange),
});

host.onCommand(async ({ request, action, args }) => {
  try { host.respond({ request, value: await commands[action](...args) }); }
  catch (error) { host.respond({ request, error: error.message }); }
});
host.ready();

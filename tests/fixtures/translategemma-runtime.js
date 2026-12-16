// Installed in the test-only Transformers.js module by both browser hosts.
// Keep the real Worker in charge of template selection, generation and decoding.
export const gemmaRuntime = String.raw`
  function fixturePipeline(mode) {
    const tokenizer = (prompt, options) => {
      if (options.add_special_tokens !== false || options.truncation !== false) throw Error('Unsafe tokenization');
      return { input_ids: { prompt, dims: [1, 100] } };
    };
    tokenizer.apply_chat_template = messages => {
      const c = messages[0].content[0];
      if (c.type !== 'text' || !['en', 'ja', 'fr', 'de'].includes(c.source_lang_code) || c.target_lang_code === c.source_lang_code) throw Error('Wrong direction prompt');
      return JSON.stringify(c);
    };
    tokenizer.decode = tokens => tokens[0];
    const model = {
      config: { max_position_embeddings: 8192, eos_token_id: 1 },
      async generate({ input_ids, do_sample, max_new_tokens }) {
        if (do_sample !== false || max_new_tokens <= 256 || max_new_tokens > 8092) throw Error('Wrong generation settings');
        if (mode === 'inference-error') throw Error('Inference failed');
        const { prompt } = input_ids;
        let text, target;
        if (prompt.startsWith('<bos>')) {
          target = prompt.match(/ to ([^()]+) \([^)]+\) translator/)[1];
          const marker = 'text into ' + target + ':\n\n\n';
          if (!prompt.includes('<reference_context>\n') || !prompt.includes(marker)) throw Error('Missing official-aligned context/target sections');
          text = prompt.split(marker).at(-1).split('<end_of_turn>')[0];
        } else {
          const c = JSON.parse(prompt);
          text = c.text;
          target = { ja: 'Japanese', en: 'English', de: 'German', fr: 'French' }[c.target_lang_code];
        }
        if (text === 'fail') throw Error('Controlled GPU memory failure');
        await new Promise(resolve => setTimeout(resolve, text === 'slow' ? 2000 : 10));
        const outputs = text === 'zero' ? [] : text === 'multi' ? ['first', 'second'] : [target + ': ' + text];
        return { tolist: () => outputs.map(output => [...Array(100).fill(0), output, 1n]) };
      }
    };
    return { tokenizer, model };
  }
`;

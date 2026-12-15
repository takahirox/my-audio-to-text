import { readFile } from 'node:fs/promises';
import { desktopModels } from '../desktop/models.js';

// Resolve the same manifests the Workers and Models page use. Only the
// checked-in local manifest files are inputs to generation.
const directory = new URL('../extension/', import.meta.url).href;
globalThis.fetch = async input => {
  const url = new URL(input);
  if (!url.href.startsWith(directory) || !/^[\w-]+-assets\.json$/.test(url.href.slice(directory.length))) {
    throw Error('Expected a packaged graph model manifest.');
  }
  return new Response(await readFile(url));
};
const catalogs = {}, assets = {};
for (const model of desktopModels) {
  const { files } = await model.manifest();
  assets[model.key] = files.map(({ url, sourceURL, bytes }) => ({ url, sourceURL, bytes }));
  catalogs[model.key] = Object.fromEntries(files.map(file => {
    if (new URL(file.sourceURL).protocol !== 'https:') throw Error('Expected an HTTPS model source.');
    return [file.sourceURL, file.bytes];
  }));
}
console.log(JSON.stringify(process.argv.includes('--files') ? assets : catalogs, null, 2));

import { readFileSync } from 'node:fs';
import { test, expect } from './library-fixture.js';
import { graphTools } from '../../extension/graph-tools.js';

test.use({ webMCP: true });
test('real WebMCP discovery and authoring on the extension Graph Library origin', async ({ libraryExtension }) => {
  const { page, context } = libraryExtension;
  const version = context.browser().version();
  const api = await page.evaluate(() => ['registerTool', 'getTools', 'executeTool'].map(key => typeof document.modelContext?.[key]));
  console.log('Chrome', version, 'extension document.modelContext', api);
  test.skip(api.includes('undefined'), 'WebMCP testing API unavailable on this extension origin');
  const discover = () => page.evaluate(async () => (await document.modelContext.getTools()).map(tool => tool.name).sort());
  const names = graphTools.map(tool => tool.name).sort();
  await expect.poll(discover).toEqual(names);
  const call = (name, args = {}) => page.evaluate(async ({ name, args }) => {
    const context = document.modelContext;
    const tool = (await context.getTools()).find(item => item.name === name);
    return JSON.parse(await context.executeTool(tool, JSON.stringify(args)));
  }, { name, args });
  const graph = JSON.parse(readFileSync('docs/examples/japanese-dictation.json'));
  expect((await call('list_node_types')).host).toBe('extension');
  expect((await call('validate_graph', { graph })).warnings).toEqual([]);
  const saved = await call('create_graph', { name: 'WebMCP dictation', graph });
  await expect(page.getByRole('button', { name: 'Open details for WebMCP dictation' })).toBeVisible();
  expect((await call('get_graph', { id: saved.id })).graph).toEqual(graph);
  graph.nodes.find(node => node.type === 'Button').settings.label = 'Check';
  const updated = await call('update_graph', { id: saved.id, revision: saved.revision, graph });
  expect(updated.revision).not.toBe(saved.revision);
  await page.reload();
  await expect.poll(discover).toEqual(names);
  expect((await call('list_graphs')).graphs).toContainEqual(updated);
  expect((await call('get_graph', { id: saved.id })).graph).toEqual(graph);
  expect(await page.evaluate(async () => (await import('./graph-library.js')).readLibrary(localStorage).assignments))
    .toEqual({ live: 'default-live', webVoice: null });
});

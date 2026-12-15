import { readFileSync, writeFileSync } from 'node:fs';
import { callGraphTool, extensionHost } from '../extension/graph-tools.js';
import { desktopHost } from '../desktop/graph-tools.js';
import { requestGraph } from '../desktop/graph-socket.js';

const usage = `node scripts/graph-cli.js
  catalog HOST
  validate HOST FILE
  inspect HOST FILE
  write HOST FILE DESTINATION
  live list
  live get ID
  live export ID
  live validate FILE [ID]
  live create NAME FILE
  live update ID REVISION FILE
  mcp
HOST is desktop or extension. FILE may be - for stdin.
The live subcommands and MCP use the running desktop app's MAT_GRAPH_SOCKET.`;
const invalid = () => { throw Object.assign(Error(usage), { code: 'USAGE' }); };
const read = file => JSON.parse(readFileSync(file === '-' ? 0 : file, 'utf8'));
async function run([command, ...args]) {
  const [target, first, second, third] = args;
  if (command === 'mcp' && !args.length) {
    await import('./graph-mcp.js');
    return;
  }
  if (command === 'live') {
    if (target === 'list' && args.length === 1) return requestGraph('list_graphs', {});
    if (target === 'get' && args.length === 2) return requestGraph('get_graph', { id: first });
    if (target === 'export' && args.length === 2) return (await requestGraph('get_graph', { id: first })).graph;
    if (target === 'validate' && [2, 3].includes(args.length)) return requestGraph('validate_graph', { graph: read(first), id: second });
    if (target === 'create' && args.length === 3) return requestGraph('create_graph', { name: first, graph: read(second) });
    if (target === 'update' && args.length === 4) return requestGraph('update_graph', { id: first, revision: second, graph: read(third) });
    invalid();
  }
  const host = target === 'extension' ? extensionHost : target === 'desktop' ? desktopHost : invalid();
  if (command === 'catalog' && args.length === 1) return callGraphTool(host, 'list_node_types');
  if (!(['validate', 'inspect'].includes(command) && args.length === 2 || command === 'write' && args.length === 3)) invalid();
  const graph = read(first);
  const report = await callGraphTool(host, 'validate_graph', { graph });
  if (command === 'inspect') return { graph, ...report };
  if (command === 'write') writeFileSync(second, JSON.stringify(graph, null, 2) + '\n', { mode: 0o600 });
  return report;
}

try {
  if (process.argv[2] === '--help') console.log(usage);
  else {
    const result = await run(process.argv.slice(2));
    if (result !== undefined) console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(JSON.stringify({ error: error.message }));
  process.exitCode = error.code === 'USAGE' ? 2 : error.code === 'UNAVAILABLE' ? 3 : 1;
}

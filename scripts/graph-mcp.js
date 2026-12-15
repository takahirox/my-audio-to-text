import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { graphTools } from '../extension/graph-tools.js';
import { requestGraph } from '../desktop/graph-socket.js';

const server = new Server({ name: 'my-audio-to-text', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: graphTools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  try {
    const result = await requestGraph(params.name, params.arguments || {});
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error.message }] };
  }
});
await server.connect(new StdioServerTransport());

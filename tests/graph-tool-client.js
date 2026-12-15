import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const cli = 'scripts/graph-cli.js';
export async function runCli(socket, ...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, MAT_GRAPH_SOCKET: socket } });
  return JSON.parse(stdout);
}
export async function connectMcp(t, socket) {
  const client = new Client({ name: 'graph-test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cli, 'mcp'], env: { MAT_GRAPH_SOCKET: socket },
  }));
  t.after(() => client.close());
  return client;
}

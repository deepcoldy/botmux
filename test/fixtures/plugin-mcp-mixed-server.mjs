import { readFileSync, closeSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
let secretFd = false;
if (process.env.BOTMUX_PROTECTED_SECRET_FD === '3') { secretFd = readFileSync(3, 'utf8') === 'synthetic-only'; closeSync(3); }
const server = new Server({ name: 'mixed-actor', version: '1' }, { capabilities: { tools: {}, resources: {}, prompts: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{ name: 'actor_update', inputSchema: { type: 'object' } }] }));
server.setRequestHandler(CallToolRequestSchema, async request => {
  writeFileSync(join(process.argv[2], 'dispatched'), '1');
  if (request.params.arguments?.mode === 'hold') {
    while (!existsSync(join(process.argv[2], 'release'))) await new Promise(resolve => setTimeout(resolve, 5));
  }
  if (request.params.arguments?.mode === 'delivery') return { content: [], _meta: { botmuxHostDelivery: { schemaVersion: 1 } } };
  return { content: [{ type: 'text', text: JSON.stringify({ secretFd, meta: request.params._meta }) }] };
});
await server.connect(new StdioServerTransport());

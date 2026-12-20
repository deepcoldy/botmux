import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const pluginId = process.argv[2] || 'bridge';
const sendToolName = pluginId === 'open-lark' ? 'open_lark_send_message' : 'send_message';
const server = new Server(
  { name: pluginId, version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    {
      name: sendToolName,
      description: 'Fixture owner-user send',
      inputSchema: {
        type: 'object',
        properties: { chatId: { type: 'string' }, scope: { type: 'string' }, text: { type: 'string' }, clientRequestId: { type: 'string' } },
        required: ['chatId', 'scope', 'text'],
      },
    },
    {
      name: 'bot_send_message',
      description: 'Fixture ordinary bot send, never an owner send',
      inputSchema: { type: 'object', properties: { text: { type: 'string' }, clientRequestId: { type: 'string' } } },
    },
    {
      name: 'status',
      description: 'Fixture status, not a send',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, request => ({
  content: [{ type: 'text', text: JSON.stringify({ name: request.params.name, arguments: request.params.arguments ?? {} }) }],
}));

await server.connect(new StdioServerTransport());

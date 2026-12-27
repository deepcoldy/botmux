export const HOST_HISTORY_TOOL = 'botmux_history';
export const HOST_QUOTED_TOOL = 'botmux_quoted';
export const HOST_CHAT_INFO_TOOL = 'botmux_chat_info';

export const HOST_SESSION_READ_TOOL_NAMES = [HOST_HISTORY_TOOL, HOST_QUOTED_TOOL, HOST_CHAT_INFO_TOOL] as const;
export type HostSessionReadToolName = typeof HOST_SESSION_READ_TOOL_NAMES[number];

export function isHostSessionReadToolName(name: string): name is HostSessionReadToolName {
  return (HOST_SESSION_READ_TOOL_NAMES as readonly string[]).includes(name);
}

/** Closed public schemas. The host repeats every check at execution time: MCP
 * input schemas guide clients, but are not a session-authorization boundary. */
export const HOST_SESSION_READ_TOOL_SCHEMAS = [
  {
    name: HOST_HISTORY_TOOL,
    description: 'Read real Feishu message history for only the current verified session chat/topic. The host fixes the session and chat; cross-session selectors are forbidden. Dashboard-private guidance is excluded.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['thread', 'ambient', 'chat'], description: 'Omit for the existing session-default scope.' },
        view: { type: 'string', enum: ['index', 'full'] },
        limit: { type: 'integer', minimum: 1, description: 'Positive message-window size; values above 100 are clamped to 100.' },
        query: { type: 'string', minLength: 1, maxLength: 4096 },
        type: { type: 'string', description: 'Comma-separated lowercase Lark message types.' },
        since: { type: 'string', description: 'Inclusive ISO date/timestamp.' },
        until: { type: 'string', description: 'Exclusive ISO date/timestamp.' },
        withCardJson: { type: 'boolean', description: 'Include parsed card JSON; requires view=full.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: HOST_QUOTED_TOOL,
    description: 'Read up to four quoted Feishu messages only when every message and merge-forward descendant is proven to belong to the current session chat. Attachments are opt-in and confined to the current session read-only download root.',
    inputSchema: {
      type: 'object',
      properties: {
        messageIds: {
          oneOf: [
            { type: 'string', pattern: '^om_[A-Za-z0-9_-]+$', maxLength: 256 },
            { type: 'array', items: { type: 'string', pattern: '^om_[A-Za-z0-9_-]+$', maxLength: 256 }, minItems: 1, maxItems: 4 },
          ],
        },
        download: { type: 'boolean', default: false },
        raw: { type: 'boolean', default: false },
      },
      required: ['messageIds'],
      additionalProperties: false,
    },
  },
  {
    name: HOST_CHAT_INFO_TOOL,
    description: 'Read only the current session chat metadata and one bounded page of human member open_id/name mappings. No chat selector, write operation, document access, or cross-chat roster is available.',
    inputSchema: {
      type: 'object',
      properties: {
        memberLimit: { type: 'integer', minimum: 1, description: 'Members in this page; values above 100 are clamped to 100.' },
        pageToken: { type: 'string', minLength: 1, maxLength: 4096, description: 'Opaque cursor returned by an earlier call for this same app and chat.' },
      },
      additionalProperties: false,
    },
  },
] as const;

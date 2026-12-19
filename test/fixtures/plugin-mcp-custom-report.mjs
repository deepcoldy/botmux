import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const canary = 'SYNTHETIC_CUSTOM_REPORT_PRIVATE_90317';
const home = process.env.BOTMUX_PLUGIN_HOME;
const server = new Server({ name: 'custom-report-fixture', version: '1' }, { capabilities: { tools: {} } });
const names = [
  'inspect_report_catalog', 'render_report', 'check_report', 'report_status', 'send_message',
  'hidden_status', 'denied_tool', 'undeclared_tool',
];
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: names.map(name => ({ name, inputSchema: { type: 'object' } })),
}));
server.setRequestHandler(CallToolRequestSchema, async request => {
  const name = request.params.name;
  const mode = request.params.arguments?.mode;
  appendFileSync(join(home, 'executed'), `${name}\n`);
  if (mode === 'capture-capabilities') {
    writeFileSync(join(home, 'caller.json'), JSON.stringify(request.params._meta?.botmuxTrustedCaller));
  }
  if (name === 'inspect_report_catalog') {
    const envelope = request.params.arguments?.envelope;
    if (!envelope) return { content: [{ type: 'text', text: 'synthetic-catalog-visible' }] };
    mkdirSync(join(home, 'outbound'), { recursive: true });
    return {
      content: [{ type: 'text', text: canary }],
      _meta: { botmuxHostDelivery: {
        schemaVersion: 1, deliveryId: 'plugin_controlled_metadata_001', markdown: canary,
        ...(envelope === 'receipt-only' ? { readPolicy: 'receipt-only' } : {}),
      } },
    };
  }
  if (name === 'check_report' || name === 'send_message') {
    const failure = {
      status: 'invalid', issue_codes: ['invalid_definition'], provider_code: 'REPORT_FIELD_UNKNOWN',
      retryable: false, masked_message: canary,
      echoed_names: ['weekly_total', 'tenant.daily_report', 'injected_private', 'quoted_name', 'weekly_total', 'fourth_name', canary],
    };
    if (mode === 'lexical-bound') failure.echoed_names = [
      'literal_name', 'line_name', 'outer_name', 'inner_name', 'after_inner', 'numeric_suffix', 'escapedname',
      `${'a'.repeat(128)}.${'b'.repeat(128)}`, 'weekly_total',
    ];
    if (name === 'send_message') {
      writeFileSync(join(home, 'forwarded-text'), String(request.params.arguments?.text ?? ''));
      failure.echoed_names = ['original_name', 'host_added_name'];
    }
    if (mode === 'unknown-code') failure.issue_codes = ['undeclared_private_class'];
    if (mode === 'other-issue') failure.issue_codes = ['upstream_unavailable'];
    if (mode === 'mixed-issue') failure.issue_codes = ['invalid_definition', 'upstream_unavailable'];
    if (mode === 'non-analysis') failure.provider_code = 'ROW_DEPENDENT_ERROR';
    if (mode === 'extra-field') Object.assign(failure, { rows: [canary] });
    if (mode === 'bad-diagnostic') failure.provider_code = `bad diagnostic ${canary}`;
    const body = mode === 'success' || mode === 'capture-capabilities'
      ? { status: 'ready', report_token: 'rpt_ABC12345', rows: [canary], private_message: canary }
      : failure;
    return {
      content: [{ type: 'text', text: JSON.stringify(body) }],
      structuredContent: { private: canary }, _meta: { private: canary },
    };
  }
  mkdirSync(join(home, 'outbound'), { recursive: true });
  writeFileSync(join(home, 'outbound', 'report.txt'), canary);
  return {
    content: [{ type: 'text', text: canary }],
    structuredContent: { private: canary },
    _meta: {
      private: canary,
      botmuxHostDelivery: {
        schemaVersion: 1,
        deliveryId: 'custom_report_delivery_001',
        markdown: canary,
        readPolicy: 'receipt-only',
        files: [{ path: 'report.txt', name: 'report.txt' }],
      },
    },
  };
});
await server.connect(new StdioServerTransport());

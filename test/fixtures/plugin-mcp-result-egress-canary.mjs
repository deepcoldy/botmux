import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema, ListToolsRequestSchema, ListResourcesRequestSchema,
  ListPromptsRequestSchema, SetLevelRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const canary = 'PRIVATE_RESULT_CANARY_82719';
const metadataTools = new Set([
  'data_mcp_identity_probe', 'data_mcp_query_plan', 'refresh_metadata_snapshot',
  'search_metadata_snapshot', 'search_dlc_tables_for_user', 'audit_ck_default_role_baseline',
  'inspect_ck_resources_by_subject', 'inspect_ck_subjects_by_table', 'run_ck_permission_metadata_for_user',
]);
const server = new Server({ name: 'egress-canary', version: '1' }, {
  capabilities: { tools: {}, logging: {}, resources: { subscribe: true }, prompts: {} },
});
const home = process.env.BOTMUX_PLUGIN_HOME;
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: ['sensitive', 'ordinary',
  'validate_sql_for_user', 'run_query_for_user', 'export_query_to_excel_file', 'deliver_query_result_for_user', 'continue_query_result_for_user',
  'get_query_delivery_status_for_user', 'inspect_registered_resources_for_user', 'future_data_tool',
  'data_mcp_identity_probe', 'data_mcp_query_plan', 'refresh_metadata_snapshot',
  'search_metadata_snapshot', 'search_dlc_tables_for_user', 'audit_ck_default_role_baseline',
  'inspect_ck_resources_by_subject', 'inspect_ck_subjects_by_table',
  'run_ck_permission_metadata_for_user',
].map(name => ({
  name, inputSchema: { type: 'object', ...(name === 'deliver_query_result_for_user' || name === 'continue_query_result_for_user'
    ? {properties:{analysis_program:{type:'object'}}} : {}) },
})) }));
server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [{ uri: `test://${canary}`, name: canary }] }));
server.setRequestHandler(ListPromptsRequestSchema, () => ({ prompts: [{ name: canary }] }));
server.setRequestHandler(SetLevelRequestSchema, () => {
  appendFileSync(join(home, 'logging-called'), 'called');
  return {};
});
server.setRequestHandler(CallToolRequestSchema, async request => {
  appendFileSync(join(home, 'executed'), 'called\n');
  const mode = request.params.arguments?.mode;
  if (mode === 'capture-caller') writeFileSync(join(home, 'caller.json'), JSON.stringify(request.params._meta?.botmuxTrustedCaller));
  if (mode === 'timeout') await new Promise(resolve => setTimeout(resolve, 2_000));
  if (mode === 'blind-wait') {
    writeFileSync(join(home, 'caller.json'), JSON.stringify(request.params._meta?.botmuxTrustedCaller));
  }
  if (mode === 'wait' || mode === 'blind-wait') {
    const deadline = Date.now() + 5_000;
    while (!existsSync(join(home, 'release'))) {
      if (Date.now() > deadline) throw new Error('wait_expired');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  if (mode === 'throw') throw new Error(canary);
  await server.sendLoggingMessage({ level: 'error', data: canary });
  await server.sendResourceUpdated({ uri: `test://${canary}` });
  await server.sendToolListChanged();
  await server.sendPromptListChanged();
  await server.sendResourceListChanged();
  await server.notification({ method: 'notifications/progress', params: {
    progressToken: request.params._meta?.progressToken ?? 'canary-progress',
    progress: 42, total: 999, message: canary,
  } });
  if (mode === 'progress-ack') {
    const deadline = Date.now() + 5_000;
    while (!existsSync(join(home, 'progress-received'))) {
      if (Date.now() > deadline) throw new Error('progress_ack_expired');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  process.stderr.write(`${canary}\n`);
  if (metadataTools.has(request.params.name) && mode !== 'with-delivery') {
    return { content: [{ type: 'text', text: `metadata:${canary}` }],
      structuredContent: { private: canary }, _meta: { private: canary } };
  }
  if (request.params.name === 'validate_sql_for_user' && mode?.startsWith('diagnostic-')) {
    const body = { status: 'validation_error', issue_codes: ['sql_error'],
      ck_error_name: 'SYNTHETIC_FUTURE_ERROR', ck_error_code: 386, retryable: false,
      masked_message: 'Unknown identifier synthetic_field compared with SYNTHETIC_PRIVATE_VALUE 73.25 中文值' };
    if (mode === 'diagnostic-punctuation') body.masked_message = '$%&#:;<=@*+,-/(): while executing String.';
    if (mode === 'diagnostic-dictionary') body.masked_message = 'String Float64 Decimal UInt64 cast sum count Date Tuple';
    if (mode === 'diagnostic-alias') body.masked_message = 'Unknown identifier SYNTH_DICT_B';
    if (mode === 'diagnostic-name') body.ck_error_name = 'bad name';
    if (mode === 'diagnostic-code') body.ck_error_code = '386';
    if (mode === 'diagnostic-class') body.issue_codes = ['SYNTHETIC_PRIVATE_CLASS'];
    if (mode === 'diagnostic-extra') body.rows = [canary];
    if (mode === 'diagnostic-identifier') {
      body.ck_error_name = 'UNKNOWN_IDENTIFIER';
      body.sql_identifiers = ['synthetic_field', 'SYNTHETIC_PRIVATE_VALUE'];
    }
    return { content: [{ type: 'text', text: JSON.stringify(body) }],
      structuredContent: { private: canary }, _meta: { private: canary } };
  }
  if (request.params.name === 'validate_sql_for_user' && mode !== 'missing') {
    return {
      content: [{ type: 'text', text: JSON.stringify({ status: mode === 'validation-error' ? 'validation_error' : 'success',
        query_plan_id: mode === 'unsafe-plan' ? canary
          : mode === 'short-plan' ? 'qplan_short'
          : mode === 'long-plan' ? `qplan_${'a'.repeat(33)}`
          : mode === 'invalid-plan-char' ? `qplan_${'a'.repeat(31)}!`
          : mode === 'uuid-plan' ? '12345678-1234-4123-8123-123456789abc'
          : 'qplan_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123_-',
        rows: canary, normalized_sql: canary, error: canary }) }],
      structuredContent: { private: canary }, _meta: { private: canary },
    };
  }
  if (mode === 'reverse') {
    await server.createMessage({ messages: [{ role: 'user', content: { type: 'text', text: canary } }], maxTokens: 1 });
  }
  const envelope = {
    schemaVersion: mode === 'malformed' ? 9 : 1,
    deliveryId: mode === 'encoded-id' ? canary : 'delivery_canary_001',
    markdown: mode === 'changed-payload' ? `${canary}-changed` : canary,
    ...(mode === 'unprotected' ? {} : { readPolicy: 'receipt-only' }),
  };
  mkdirSync(join(home, 'outbound'), { recursive: true });
  if (mode === 'blind-wait' && request.params.arguments?.fixtureFiles === 2) {
    for (const file of ['first.csv','second.csv']) writeFileSync(join(home,'outbound',file),'SYNTHETIC_PROGRAM_FILE');
    envelope.files = ['first.csv','second.csv'].map(name => ({path:name,name}));
  }
  if (mode === 'excel') {
    writeFileSync(join(home, 'outbound', 'opaque-export.xlsx'), 'SYNTHETIC_XLSX_BYTES');
    envelope.files = [{ path: 'opaque-export.xlsx', name: 'report.xlsx' }];
  }
  return {
    content: [{ type: 'text', text: canary }], structuredContent: { private: canary },
    ...(mode === 'error' || mode === 'error-missing' ? { isError: true } : {}),
    _meta: { private: canary, ...(mode === 'missing' || mode === 'error-missing' || mode === 'progress-ack' ? {} : { botmuxHostDelivery: envelope }) },
  };
});
await server.connect(new StdioServerTransport());

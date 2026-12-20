import { describe, expect, it } from 'vitest';
import {
  assertConfiguredSkillApiDefinitions, BYTEDCLI_API_COMMAND_SEED, describeConfiguredSkillApi,
  describeSkillApi, matchSkillApi, validatePickoDistribution,
} from '../src/core/bytedcli-skill-api.js';
import { withBytedcliRegistrySync } from '../src/core/bytedcli-registry-context.js';
import type { BytedcliCommandRegistry, BytedcliConfiguredApiCommand } from '../src/core/bytedcli-config-types.js';

const summary = { flowKind: 'dev', background: { a: true }, goal: 'fix', scope: ['module'], unknown: null };
const anomaly = { regionGroup: 'cn-north', body: {
  notification_policy_id: ['0123456789abcdef01234567'], page_number: 1, page_size: 50,
  recovered_at_start: '2026-01-01T00:00:00Z', recovered_at_end: '2026-03-05T00:00:00Z',
  region: 'China-North6', severity_level: ['warning'], sort_by_list: [{ field: 'created_at', order: 'desc' }],
  space_id: '0123456789abcdef01234567', status: ['triggered'],
} };
const esQuery = { size: 0, query: { bool: { filter: [
  { term: { entity_status: 6 } }, { range: { entity_end_time: { gt: 1800000000 } } },
] } }, aggs: { '字段分布': { terms: { field: 'is_gift', size: 20 } } } };
export const apiExamples: Readonly<Record<string, unknown>> = {
  'skill-api.selfdo.auth.me': {},
  'skill-api.selfdo.draft.get': { draftId: 'draft-1' },
  'skill-api.selfdo.creation.advance': { jobId: 'job-1' },
  'skill-api.selfdo.draft.create': { bizLine: 'mix', flowKind: 'dev', rawInput: 'fix', idempotencyKey: 'key-1' },
  'skill-api.selfdo.quest.message': { questId: 'quest-1', body: 'continue' },
  'skill-api.selfdo.draft.advance': { draftId: 'draft-1', trigger: 'poll' },
  'skill-api.selfdo.draft.turn': { draftId: 'draft-1', clientMessageId: 'message-1', expectedRevision: 0,
    questionId: null, optionId: 'option-1', additionalText: '', marker: null, idempotencyKey: 'key-1' },
  'skill-api.selfdo.draft.summary': { draftId: 'draft-1', expectedRevision: 1, title: 'fix', summary, idempotencyKey: 'key-1' },
  'skill-api.selfdo.draft.submit': { draftId: 'draft-1', expectedRevision: 1, title: 'fix', summary,
    idempotencyKey: 'key-1', inviteeEmails: ['user@example.test'] },
  'skill-api.argos.duties.get': { name: 'demo-duty' },
  'duty.plan.get': { name: 'demo-duty' },
  'skill-api.argos.anomalies.list': anomaly,
  'skill-api.oncall.knowledge.search': { query: 'question', directory: 69 },
  'skill-api.mindai.auth.status': {},
  'skill-api.mindai.tasks.events': { taskId: 'task-1', lastEventId: 'event:2' },
  'skill-api.mindai.tasks.create': { query: 'chart', scene: 'lark_whiteboard_gen', source: 'dr', config: { client: 'mindai-chart-generation-skill' } },
  'skill-api.mindai.tasks.resume': { taskId: 'task-1', response: 'continue', attachmentUrls: ['https://example.test/image.png'], source: 'chat' },
  'skill-api.mindai.attachment.upload': { name: '设计.txt', mimeType: 'text/plain', dataBase64: 'YQ==' },
  'skill-api.bits.release.get': { ticketId: '123' },
  'skill-api.bits.release.tasks.list': { ticketId: '123', workspaceId: '456', page: 1 },
  'skill-api.bits.release.owner.update': { ticketId: '123', version: '7', releaseApprovers: ['alice'] },
  'es.search.picko-tag-distribution': esQuery,
};
const args = (id: string, input: unknown) => ['skill-api', id.slice(10), '--request', JSON.stringify(input)];
const get = (...path: (string | number)[]) => ({ $get: path });
const op = (name: string, ...values: unknown[]) => ({ $op: name, args: values });
const routeInvocation = (path: string[], extra: Record<string, unknown> = {}): BytedcliConfiguredApiCommand['invocations'][number] =>
  ({ path, aliases: [], flags: {}, required: [], input: {}, argv: ['route', ...path], ...extra });
const routeDefinition = (invocations: BytedcliConfiguredApiCommand['invocations']): BytedcliConfiguredApiCommand => ({
  id: 'custom.route', effect: 'read', realm: 'gdpr', input: true,
  request: { effect: 'read', realm: 'gdpr', url: 'https://custom.example.test/route', method: 'GET', headers: {} }, invocations,
});

describe('configured Skill API contracts', () => {
  it('compiles every migration contract and preserves closed input admission', () => {
    expect(() => assertConfiguredSkillApiDefinitions(BYTEDCLI_API_COMMAND_SEED)).not.toThrow();
    expect(Object.keys(apiExamples).sort()).toEqual(BYTEDCLI_API_COMMAND_SEED.map(entry => entry.id).sort());
    for (const entry of BYTEDCLI_API_COMMAND_SEED) {
      const value = apiExamples[entry.id];
      expect(describeConfiguredSkillApi(entry.id, value, BYTEDCLI_API_COMMAND_SEED)).toMatchObject({ id: entry.id, effect: entry.effect, realm: entry.realm });
      expect(() => describeConfiguredSkillApi(entry.id, { ...(value as object), undeclared: true }, BYTEDCLI_API_COMMAND_SEED)).toThrow();
    }
  });

  it('retains SelfDo revision, summary and submission semantics', () => {
    const id = 'skill-api.selfdo.draft.submit', value = apiExamples[id] as Record<string, unknown>;
    const request = describeSkillApi(id, value);
    expect(request.url).toBe('https://selfdo.bytedance.net/api/quest/draft/draft-1/create');
    expect(request.body).toEqual({ expectedRevision: 1, title: 'fix', summary, idempotencyKey: 'key-1', inviteeEmails: ['user@example.test'] });
    expect(() => describeSkillApi(id, { ...value, inviteeEmails: undefined })).not.toThrow();
    for (const invalid of [{ ...value, expectedRevision: -1 }, { ...value, expectedRevision: 0.5 }, { ...value, title: 'x'.repeat(41) },
      { ...value, inviteeEmails: ['invalid'] }, { ...value, inviteeEmails: Array(31).fill('u@example.test') },
      { ...value, summary: { ...summary, background: 'x'.repeat(65536) } }, { ...value, summary: { flowKind: 'dev' } }]) {
      expect(() => describeSkillApi(id, invalid)).toThrow();
    }
    expect(() => describeSkillApi('skill-api.selfdo.draft.turn', { ...(apiExamples['skill-api.selfdo.draft.turn'] as object), additionalText: '\0' })).not.toThrow();
    expect(() => describeSkillApi('skill-api.selfdo.draft.turn', { ...(apiExamples['skill-api.selfdo.draft.turn'] as object), questionId: '' })).toThrow();
  });

  it('keeps the inclusive Argos 63-day limit and fixed sorting/paging', () => {
    expect(describeSkillApi('skill-api.argos.anomalies.list', anomaly)).toMatchObject({
      headers: { 'x-argos-alarm-region-group-fe': 'cn-north', referer: 'https://cloud.bytedance.net/argos/alarm/space/0123456789abcdef01234567' },
      body: anomaly.body,
    });
    for (const patch of [{ recovered_at_end: '2026-03-05T00:00:00.001Z' }, { recovered_at_end: anomaly.body.recovered_at_start },
      { recovered_at_start: 'invalid' }, { page_size: 100 }, { sort_by_list: [{ field: 'updated_at', order: 'desc' }] }]) {
      expect(() => describeSkillApi('skill-api.argos.anomalies.list', { ...anomaly, body: { ...anomaly.body, ...patch } })).toThrow();
    }
    expect(() => describeSkillApi('skill-api.argos.anomalies.list', { ...anomaly, body: { ...anomaly.body, sort_by_list: [{ order: 'desc', field: 'created_at' }] } })).toThrow();
  });

  it.each([[69, 0.6], [71, 0.2]])('keeps MCP request inputs for directory %s', (directory, score) => {
    expect(describeSkillApi('skill-api.oncall.knowledge.search', { query: 'question', directory })).toMatchObject({
      url: 'mcp://bytedance.mcp.ecom_marketing_rd_platform/ecom_marketing_rd_platform_retrieval_knowledge',
      body: { search_condition: { query: 'question', space_ids: [12], leaf_directory_ids: [directory], status: [4], top_k: 5, score },
        search_option: { enable_reranker: true, enable_expand_scope: false } },
    });
    expect(() => describeSkillApi('skill-api.oncall.knowledge.search', { query: 'question', directory, topK: 21 })).toThrow();
  });

  it('retains MindAI byte metadata, MIME files and configured SSE handling', () => {
    expect(describeSkillApi('skill-api.mindai.attachment.upload', apiExamples['skill-api.mindai.attachment.upload']).body).toEqual({
      attachment: { type: 'file', key: '设计.txt', content: 'data:text/plain;base64,YQ==', metadata: { name: '设计.txt', size: 1, type: 'text/plain' } },
    });
    expect(describeSkillApi('skill-api.mindai.attachment.upload', { name: 'image.png', mimeType: 'image/png', dataBase64: 'YWI=' }).body).toMatchObject({
      attachment: { type: 'image', metadata: { size: 2 } },
    });
    for (const patch of [{ name: '../file' }, { name: 'a\\b' }, { name: 'a\0b' }, { mimeType: 'bad' }, { dataBase64: 'Y=' }, { dataBase64: 'YWJj=' }]) {
      expect(() => describeSkillApi('skill-api.mindai.attachment.upload', { ...(apiExamples['skill-api.mindai.attachment.upload'] as object), ...patch })).toThrow();
    }
    expect(describeSkillApi('skill-api.mindai.tasks.events', { taskId: 'task-1' })).toMatchObject({ responseMode: 'sse', headers: { accept: 'text/event-stream', 'Last-Event-ID': '' } });
    expect(() => describeSkillApi('skill-api.mindai.tasks.events', { taskId: 'task-1', lastEventId: undefined })).not.toThrow();
  });

  it('keeps Picko positional filters and aggregation restrictions in data', () => {
    expect(validatePickoDistribution(esQuery)).toBe(esQuery);
    for (const value of [
      { ...esQuery, query: { bool: { filter: [...esQuery.query.bool.filter].reverse() } } },
      { ...esQuery, aggs: { a: esQuery.aggs['字段分布'], b: esQuery.aggs['字段分布'] } },
      { ...esQuery, aggs: { a: { terms: { field: 'script()', size: 20 } } } },
      { ...esQuery, aggs: {} },
    ]) expect(() => validatePickoDistribution(value)).toThrow();
  });

  it('uses configured paths, aliases, schemas, URL, method, headers and body for a new operation', () => {
    const command: BytedcliConfiguredApiCommand = {
      id: 'custom.inventory.lookup', effect: 'read', realm: 'gdpr',
      input: { type: 'object', properties: { item: { type: 'string', minLength: 1, maxLength: 20 }, count: { type: 'integer', minimum: 1, maximum: 3 }, verbose: { type: 'boolean' } },
        required: ['item', 'count', 'verbose'], additionalProperties: false },
      request: { effect: 'read', realm: 'gdpr', url: op('concat', 'https://custom.example.test/item/', op('encodeURIComponent', get('input', 'item'))),
        method: 'PATCH', headers: { 'x-count': op('string', get('input', 'count')) }, body: get('input'), responseMode: 'json' },
      invocations: [{ path: ['inventory', 'fetch'], aliases: [['inventory', 'get']],
        flags: { '--item': { type: 'string', minLength: 1 }, '--count': { type: 'string', pattern: '^[1-3]$' }, '--verbose': true },
        required: ['--item', '--count'], input: { item: get('flags', '--item'), count: op('number', get('flags', '--count')), verbose: op('has', get('flags'), '--verbose') },
        argv: op('if', get('input', 'verbose'), ['inventory', 'fetch', '--item', get('input', 'item'), '--count', op('string', get('input', 'count')), '--verbose'],
          ['inventory', 'fetch', '--item', get('input', 'item'), '--count', op('string', get('input', 'count'))]) }],
    };
    expect(() => assertConfiguredSkillApiDefinitions([command])).not.toThrow();
    const result = matchSkillApi(['--verbose', 'inventory', 'get', '--item=a/b', '--count', '2'], {}, [command])!;
    expect(result.descriptor).toEqual({ id: command.id, effect: 'read', realm: 'gdpr', url: 'https://custom.example.test/item/a%2Fb', method: 'PATCH',
      headers: { 'x-count': '2' }, body: { item: 'a/b', count: 2, verbose: true }, responseMode: 'json' });
    expect(matchSkillApi(result.argv, {}, [command])).toEqual(result);
    expect(() => matchSkillApi(['inventory', 'fetch', '--item', 'a', '--count', '4'], {}, [command])).toThrow();
    expect(() => matchSkillApi(['inventory', 'fetch', '--item', 'a', '--count', '2', '--unknown', 'x'], {}, [command])).toThrow();
  });

  it('respects removed or edited paths without fallback to the migration seed', () => {
    const old = BYTEDCLI_API_COMMAND_SEED.find(entry => entry.id === 'skill-api.bits.release.get')!;
    const changed: BytedcliConfiguredApiCommand = { ...old, request: { ...old.request, url: op('concat', 'https://new.example.test/release/', get('input', 'ticketId')) },
      invocations: old.invocations.map(invocation => ({ ...invocation, path: ['release', 'details'], argv: ['release', 'details', '--request', get('canonicalJson')] })) };
    const result = matchSkillApi(['release', 'details', '--request', '{"ticketId":"123"}'], {}, [changed])!;
    expect(result.descriptor.url).toBe('https://new.example.test/release/123');
    expect(matchSkillApi(result.argv, {}, [changed])).toEqual(result);
    expect(matchSkillApi(args(old.id, { ticketId: '123' }), {}, [changed])).toBeUndefined();
    expect(matchSkillApi(args(old.id, { ticketId: '123' }), {}, [])).toBeUndefined();
    const registry: BytedcliCommandRegistry = { schema: 'botmux.bytedcli-command-registry.v3', cliVersion: 'test', catalogVersion: 'test',
      grammar: {}, business: [], apis: [], unmatched: { effect: 'unknown', identity: 'actor' } };
    withBytedcliRegistrySync(registry, () => {
      expect(matchSkillApi(args(old.id, { ticketId: '123' }))).toBeUndefined();
      expect(() => describeSkillApi(old.id, { ticketId: '123' })).toThrow();
    });
  });

  it('routes independent same-ID gates and prefix aliases by unique complete parse', () => {
    const short = routeInvocation(['foo'], {
      flags: { '--mode': { type: 'string', enum: ['short'] } }, required: ['--mode'],
      match: op('eq', get('flags', '--mode'), 'short'), argv: ['short'],
    });
    const long = routeInvocation(['foo', 'bar'], {
      flags: { '--mode': { type: 'string', enum: ['long'] } }, required: ['--mode'],
      match: op('eq', get('flags', '--mode'), 'long'), argv: ['long'],
    });
    for (const invocations of [[short, long], [long, short]]) {
      const definition = routeDefinition(invocations);
      expect(() => assertConfiguredSkillApiDefinitions([definition])).not.toThrow();
      expect(matchSkillApi(['foo', '--mode', 'short'], {}, [definition])?.argv).toEqual(['short']);
      expect(matchSkillApi(['foo', 'bar', '--mode', 'long'], {}, [definition])?.argv).toEqual(['long']);
      expect(matchSkillApi(['foo', '--mode', 'other'], {}, [definition])).toBeUndefined();
    }
    // Aliases within one invocation need the same exact-path treatment: the
    // shorter path must not hide the longer alias by failing its word count first.
    const aliases = routeDefinition([routeInvocation(['foo'], { aliases: [['foo', 'bar']] })]);
    expect(matchSkillApi(['foo'], {}, [aliases])?.argv).toEqual(['route', 'foo']);
    expect(matchSkillApi(['foo', 'bar'], {}, [aliases])?.argv).toEqual(['route', 'foo']);
    // Repeating one alias on the SAME invocation is redundant, not two matches.
    const repeated = routeDefinition([routeInvocation(['foo'], { aliases: [['foo']] })]);
    expect(matchSkillApi(['foo'], {}, [repeated])?.argv).toEqual(['route', 'foo']);
  });

  it('uses full-parse uniqueness for exact same-path alternatives without weakening failure cases', () => {
    const a = routeInvocation(['foo'], {
      flags: { '--a': { type: 'string', enum: ['x'] } }, required: ['--a'], argv: ['a'],
    });
    const b = routeInvocation(['foo'], {
      flags: { '--b': { type: 'string', enum: ['x'] } }, required: ['--b'], argv: ['b'],
    });
    for (const invocations of [[a, b], [b, a]]) {
      const definition = routeDefinition(invocations);
      expect(matchSkillApi(['foo', '--b', 'x'], {}, [definition])?.argv).toEqual(['b']);
      // Structural matches with no complete parse remain fail-closed.
      expect(() => matchSkillApi(['foo'], {}, [definition])).toThrow();
      expect(matchSkillApi(['other'], {}, [definition])).toBeUndefined();
    }
    // Two complete candidates are ambiguous rather than declaration-order wins.
    const duplicate = routeDefinition([routeInvocation(['foo']), routeInvocation(['foo'])]);
    expect(() => matchSkillApi(['foo'], {}, [duplicate])).toThrow();
  });

  it('rejects overlapping definition IDs even when only one candidate fully parses', () => {
    const read = routeDefinition([routeInvocation(['zzgate'], {
      flags: { '--a': { type: 'string', enum: ['x'] } }, required: ['--a'], match: { $literal: true }, argv: ['read-a'],
    })]);
    const writeBase = routeDefinition([routeInvocation(['zzgate'], {
      flags: { '--b': { type: 'string', enum: ['x'] } }, required: ['--b'], match: { $literal: true }, argv: ['write-b'],
    })]);
    const write = { ...writeBase, id: 'custom.write', effect: 'write' as const,
      request: { ...writeBase.request, effect: 'write' as const } };
    // Both conditional IDs apply. The read candidate's missing --a must not be
    // used as evidence that the overlapping write route is uniquely selected.
    expect(() => matchSkillApi(['zzgate', '--b', 'x'], {}, [read, write])).toThrow();
  });

  it('rejects executable templates, malformed static requests and credential headers before activation', () => {
    const old = BYTEDCLI_API_COMMAND_SEED.find(entry => entry.id === 'skill-api.bits.release.get')!;
    for (const request of [{ ...old.request, method: 'EXEC' }, { ...old.request, url: 'https://user:password@example.test/api' },
      { ...old.request, headers: { Authorization: 'secret' } }, { ...old.request, url: { $op: 'eval', args: ['code'] } }]) {
      expect(() => assertConfiguredSkillApiDefinitions([{ ...old, request }])).toThrow();
    }
    const dynamic = { ...old, request: { ...old.request, headers: get('input') } };
    expect(() => describeConfiguredSkillApi(old.id, { ticketId: '123' }, [dynamic])).not.toThrow();
    expect(() => describeConfiguredSkillApi(old.id, { ticketId: '123', jwt: 'secret' }, [dynamic])).toThrow();
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildWikiL1IndexMarkdown,
  initCompiledWiki,
  lintCompiledWiki,
  projectOntologyEntityForPrincipal,
  queryWikiGraph,
  queryWikiOntology,
  traceWikiProvenance,
} from '../src/core/wiki/index.js';
import {
  WIKI_SESSION_BLOCKED_ERROR,
  parseWikiCommandArgs,
  runWikiCommand,
} from '../src/cli/wiki-command.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeWikiWithOntology(root: string): void {
  initCompiledWiki(root, { template: 'team', now: new Date('2026-12-25T00:00:00Z') });

  // Add formal pages with v2 frontmatter (aliases, status, sources, bracketed title)
  writeFileSync(
    join(root, 'entities/api-gateway.md'),
    [
      '---',
      'title: "[Core] API Gateway"',
      'type: entity',
      'updated: 2026-12-25',
      'summary: "Primary ingress router with strict rate limits [see docs](http://example.com)"',
      'sources:',
      '  - "pr-4177"',
      'aliases:',
      '  - "gw"',
      '  - "edge-router"',
      'status: active',
      '---',
      '',
      '# API Gateway',
      '',
      'Handles external traffic.',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(root, 'decisions/drain-fence.md'),
    [
      '---',
      'title: "Drain Fence Policy"',
      'type: decision',
      'updated: 2026-12-25',
      'summary: "Always drain active turns before pod termination"',
      'sources:',
      '  - "pr-5310"',
      'aliases:',
      '  - "drain-policy"',
      'status: active',
      '---',
      '',
      '# Drain Fence Policy',
      '',
      'Enforces persistent fence before close.',
      '',
    ].join('\n'),
    'utf8',
  );

  // Build valid index.md with exact Gate 2 bijection
  const built = buildWikiL1IndexMarkdown(root, { write: true });
  expect(built.written).toBe(true);

  // Create relational ontology ledger/
  const ledgerDir = join(root, 'ledger');
  mkdirSync(ledgerDir, { recursive: true });

  writeFileSync(
    join(ledgerDir, 'schema.yaml'),
    [
      'version: 1',
      'updated: "2026-12-25"',
      'entity_types:',
      '  - person',
      '  - service',
      '  - decision',
      '  - invariant',
      'relation_types:',
      '  - owns',
      '  - depends_on',
      '  - governs',
      'entity_files:',
      '  - entities.yaml',
      'relation_files:',
      '  - relations.yaml',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(ledgerDir, 'entities.yaml'),
    [
      'entities:',
      '  - id: person:alice',
      '    type: person',
      '    title: "Alice Chen"',
      '    fact: "Primary gateway owner."',
      '    aliases:',
      '      - "alice"',
      '    sources:',
      '      - "doc:roster-v1"',
      '    updated: "2026-12-25"',
      '    props:',
      '      team: "platform"',
      '      phone: "555-0199-secret"',
      '    security:',
      '      classification: public',
      '      field_overrides:',
      '        phone: confidential',
      '',
      '  - id: service:api-gateway',
      '    type: service',
      '    title: "API Gateway"',
      '    fact: "Public ingress router."',
      '    aliases:',
      '      - "apigw"',
      '    page: "entities/api-gateway.md"',
      '    sources:',
      '      - "doc:arch-map"',
      '    updated: "2026-12-25"',
      '    props:',
      '      tier: "p0"',
      '    security:',
      '      classification: public',
      '',
      '  - id: service:legacy-proxy',
      '    type: service',
      '    title: "Legacy Proxy"',
      '    status: superseded',
      '    superseded_by: service:secret-vault',
      '    updated: "2026-12-20"',
      '    security:',
      '      classification: public',
      '',
      '  - id: service:secret-vault',
      '    type: service',
      '    title: "Secret Key Vault"',
      '    fact: "Holds HSM root keys."',
      '    aliases:',
      '      - "vault-core"',
      '    updated: "2026-12-25"',
      '    security:',
      '      classification: secret',
      '      acl_scopes:',
      '        - "sec:admin"',
      '',
      '  - id: service:billing-ledger',
      '    type: service',
      '    title: "Billing Ledger"',
      '    fact: "Downstream settlement engine."',
      '    updated: "2026-12-25"',
      '    security:',
      '      classification: public',
      '',
      '  - id: invariant:drain-before-close',
      '    type: invariant',
      '    title: "Drain Before Close"',
      '    fact: "Never terminate an active worker without persistent close fence."',
      '    page: "decisions/drain-fence.md"',
      '    sources:',
      '      - "postmortem:2026-12-14"',
      '    updated: "2026-12-25"',
      '    security:',
      '      classification: internal',
      '',
      '  - id: decision:personal-focus-rule',
      '    type: decision',
      '    title: "Personal Quiet Hours"',
      '    fact: "Suppress non-urgent nudges during deep work."',
      '    aliases:',
      '      - "quiet-hours"',
      '    updated: "2026-12-25"',
      '    security:',
      '      classification: internal',
      '      acl_scopes:',
      '        - "personal:owner"',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(ledgerDir, 'relations.yaml'),
    [
      'relations:',
      '  - s: person:alice',
      '    r: owns',
      '    t: service:api-gateway',
      '    qualifier: "primary"',
      '    weight: 1',
      '    valid_from: "2026-01-01"',
      '    valid_until: "2027-01-01"',
      '    sources:',
      '      - "doc:ownership-2026"',
      '    updated: "2026-12-25"',
      '    security:',
      '      classification: public',
      '',
      '  - s: service:api-gateway',
      '    r: depends_on',
      '    t: service:secret-vault',
      '    qualifier: "signing"',
      '    updated: "2026-12-25"',
      '    security:',
      '      classification: public',
      '',
      '  - s: service:secret-vault',
      '    r: depends_on',
      '    t: service:billing-ledger',
      '    qualifier: "audit-sink"',
      '    updated: "2026-12-25"',
      '    security:',
      '      classification: public',
      '',
      '  - s: invariant:drain-before-close',
      '    r: governs',
      '    t: service:api-gateway',
      '    updated: "2026-12-25"',
      '    security:',
      '      classification: internal',
      '',
    ].join('\n'),
    'utf8',
  );
}

describe('Compiled Wiki Relational Ontology (Phase 1)', () => {
  it('stays 100% opt-in with zero stats/behavior change when ledger/ is absent', () => {
    const dir = makeTempDir('wiki-onto-optin-');
    initCompiledWiki(dir, { template: 'personal' });

    const lint = lintCompiledWiki(dir);
    expect(lint.ok).toBe(true);
    expect(lint.stats.ledgerEntities).toBeUndefined();
    expect(lint.stats.ledgerRelations).toBeUndefined();

    const q = queryWikiOntology(dir, { query: 'anything' });
    expect(q.present).toBe(false);
    expect(q.hits).toEqual([]);

    const g = queryWikiGraph(dir, 'anything');
    expect(g.present).toBe(false);
    expect(g.nodes).toEqual([]);
  });

  it('validates a well-formed relational ledger and reports entity/relation stats in Gate 6', () => {
    const dir = makeTempDir('wiki-onto-valid-');
    writeWikiWithOntology(dir);

    const lint = lintCompiledWiki(dir);
    expect(lint.ok).toBe(true);
    expect(lint.errors).toEqual([]);
    expect(lint.stats.ledgerEntities).toBe(7);
    expect(lint.stats.ledgerRelations).toBe(4);
  });

  it('rejects dangling foreign keys, unknown predicates, duplicate edges, supersession cycles, alias conflicts, and dangling page refs', () => {
    const dir = makeTempDir('wiki-onto-bad-');
    writeWikiWithOntology(dir);

    writeFileSync(
      join(dir, 'ledger/entities.yaml'),
      [
        'entities:',
        '  - id: service:a',
        '    type: service',
        '    title: "Service A"',
        '    aliases: ["shared-alias"]',
        '    status: superseded',
        '    superseded_by: service:b',
        '    page: "entities/does-not-exist.md"',
        '  - id: service:b',
        '    type: service',
        '    title: "Service B"',
        '    status: superseded',
        '    superseded_by: service:a',
        '  - id: service:c',
        '    type: service',
        '    title: "Service C"',
        '    aliases: ["shared-alias"]',
        '  - id: service:d',
        '    type: service',
        '    title: "Service D"',
        '    aliases: ["SHARED-ALIAS"]',
        '',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      join(dir, 'ledger/relations.yaml'),
      [
        'relations:',
        '  - s: service:a',
        '    r: unknown_pred',
        '    t: service:ghost',
        '  - s: service:c',
        '    r: depends_on',
        '    t: service:d',
        '    valid_from: "2026-12-31"',
        '    valid_until: "2026-01-01"',
        '  - s: service:c',
        '    r: depends_on',
        '    t: service:d',
        '',
      ].join('\n'),
      'utf8',
    );

    const lint = lintCompiledWiki(dir);
    expect(lint.ok).toBe(false);
    expect(lint.errors.some((e) => e.includes('missing formal page'))).toBe(true);
    expect(lint.errors.some((e) => e.includes('forms a cycle'))).toBe(true);
    expect(lint.errors.some((e) => e.includes('conflicts with'))).toBe(true);
    expect(lint.errors.some((e) => e.includes('unknown relation predicate'))).toBe(true);
    expect(lint.errors.some((e) => e.includes('dangling foreign key'))).toBe(true);
    expect(lint.errors.some((e) => e.includes('duplicate relation edge'))).toBe(true);
    expect(lint.errors.some((e) => e.includes('valid_from'))).toBe(true);
  });

  it('rejects prototype pollution keys, non-finite numbers, symlinks, and enforces Gate 4/5 across all ledger YAML files', () => {
    const dir = makeTempDir('wiki-onto-sec-');
    writeWikiWithOntology(dir);

    // 1. Secret & private IM ID inside an UNDECLARED ledger YAML file still fail Gate 4 & Gate 5!
    writeFileSync(
      join(dir, 'ledger/stray.yaml'),
      [
        'note: "leaked key sk-proj-1234567890abcdef1234567890"',
        'chat: "oc_1234567890abcdef1234"',
        '',
      ].join('\n'),
      'utf8',
    );
    const secretLint = lintCompiledWiki(dir);
    expect(secretLint.ok).toBe(false);
    expect(secretLint.errors.some((e) => e.startsWith('Gate 4:') && e.includes('ledger/stray.yaml'))).toBe(true);
    expect(secretLint.errors.some((e) => e.startsWith('Gate 5:') && e.includes('ledger/stray.yaml'))).toBe(true);
    expect(secretLint.warnings.some((w) => w.includes('ledger/stray.yaml'))).toBe(true);

    // Clean stray file, test prototype pollution & non-finite numbers
    rmSync(join(dir, 'ledger/stray.yaml'));
    writeFileSync(
      join(dir, 'ledger/entities.yaml'),
      [
        'entities:',
        '  - id: service:bad',
        '    type: service',
        '    title: "Bad Service"',
        '    props:',
        '      constructor: "pollute"',
        '      bad_num: .nan',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(join(dir, 'ledger/relations.yaml'), 'relations: []\n', 'utf8');
    const protoLint = lintCompiledWiki(dir);
    expect(protoLint.ok).toBe(false);
    expect(protoLint.errors.some((e) => e.includes('invalid "props"'))).toBe(true);

    // Test symlink inside ledger/ is rejected
    const outside = makeTempDir('wiki-onto-outside-');
    writeFileSync(join(outside, 'evil.yaml'), 'entities: []\n', 'utf8');
    symlinkSync(join(outside, 'evil.yaml'), join(dir, 'ledger/link.yaml'));
    const symLint = lintCompiledWiki(dir);
    expect(symLint.ok).toBe(false);
    expect(symLint.errors.some((e) => e.includes('symlink') && e.includes('ledger/link.yaml'))).toBe(true);
  });

  it('enforces Ring 0 Principal ACL, Sub-Cell field redaction, zero search-probing leakage, and zero hidden-node BFS traversal', () => {
    const dir = makeTempDir('wiki-onto-acl-');
    writeWikiWithOntology(dir);

    const publicPrincipal = { maxClassification: 'public' as const, scopes: [] as string[] };
    const confidentialOwner = {
      maxClassification: 'confidential' as const,
      scopes: ['personal:owner'],
    };

    // 1. Sub-Cell redaction on person:alice (phone is confidential)
    const pubQuery = queryWikiOntology(dir, { query: 'alice', principal: publicPrincipal });
    expect(pubQuery.hits).toHaveLength(1);
    expect(pubQuery.hits[0]!.entity.props).toEqual({ team: 'platform' });
    expect(pubQuery.hits[0]!.entity.redactedFields).toEqual(['phone']);
    expect(pubQuery.hiddenByPrincipal).toBeGreaterThanOrEqual(3); // secret-vault, drain-before-close, personal-focus-rule

    // 2. Zero search-probing leakage: searching for redacted phone value yields 0 hits for public caller
    const probePublic = queryWikiOntology(dir, { query: '555-0199-secret', principal: publicPrincipal });
    expect(probePublic.hits).toHaveLength(0);
    const probeConf = queryWikiOntology(dir, { query: '555-0199-secret', principal: confidentialOwner });
    expect(probeConf.hits).toHaveLength(1);
    expect(probeConf.hits[0]!.entity.id).toBe('person:alice');
    expect(probeConf.hits[0]!.entity.props.phone).toBe('555-0199-secret');
    expect(probeConf.hits[0]!.entity.redactedFields).toEqual([]);

    // 3. Zero supersededBy leakage: legacy-proxy (public) -> secret-vault (secret)
    const legacyPub = queryWikiOntology(dir, { query: 'service:legacy-proxy', principal: publicPrincipal });
    expect(legacyPub.hits).toHaveLength(1);
    expect(legacyPub.hits[0]!.entity.supersededBy).toBeUndefined();

    // 4. ACL scope gating: personal-focus-rule requires personal:owner
    const noScope = queryWikiOntology(dir, {
      query: 'quiet-hours',
      principal: { maxClassification: 'internal', scopes: ['team:other'] },
    });
    expect(noScope.hits).toHaveLength(0);
    const withScope = queryWikiOntology(dir, {
      query: 'quiet-hours',
      principal: confidentialOwner,
    });
    expect(withScope.hits).toHaveLength(1);
    expect(withScope.hits[0]!.entity.id).toBe('decision:personal-focus-rule');

    // 5. Zero hidden-node BFS traversal:
    // api-gateway (public) -> secret-vault (secret) -> billing-ledger (public)
    // Public caller running 2-hop BFS from api-gateway MUST NOT cross secret-vault to reach billing-ledger!
    const pubGraph = queryWikiGraph(dir, 'apigw', { hops: 2, principal: publicPrincipal });
    const pubNodeIds = pubGraph.nodes.map((n) => n.id);
    expect(pubNodeIds).toContain('service:api-gateway');
    expect(pubNodeIds).toContain('person:alice');
    expect(pubNodeIds).not.toContain('service:secret-vault');
    expect(pubNodeIds).not.toContain('service:billing-ledger');
    expect(pubGraph.edges.every((e) => e.s !== 'service:secret-vault' && e.t !== 'service:secret-vault')).toBe(true);

    // Admin principal with secret + sec:admin CAN traverse 2 hops to billing-ledger
    const adminGraph = queryWikiGraph(dir, 'apigw', {
      hops: 2,
      principal: { maxClassification: 'secret', scopes: ['sec:admin'] },
    });
    const adminNodeIds = adminGraph.nodes.map((n) => n.id);
    expect(adminNodeIds).toContain('service:secret-vault');
    expect(adminNodeIds).toContain('service:billing-ledger');

    // Relation predicate filtering
    const ownsOnly = queryWikiGraph(dir, 'service:api-gateway', {
      hops: 1,
      relationTypes: ['owns'],
      principal: { maxClassification: 'secret', scopes: ['sec:admin'] },
    });
    expect(ownsOnly.edges.every((e) => e.r === 'owns')).toBe(true);
    expect(ownsOnly.nodes.map((n) => n.id)).toEqual(['service:api-gateway', 'person:alice']);
  });

  it('traces entity and formal page provenance with principal boundary enforcement', () => {
    const dir = makeTempDir('wiki-onto-trace-');
    writeWikiWithOntology(dir);

    const entityTrace = traceWikiProvenance(dir, 'service:api-gateway', {
      principal: { maxClassification: 'public', scopes: [] },
    });
    expect(entityTrace.resolvedKind).toBe('entity');
    expect(entityTrace.page?.relPath).toBe('entities/api-gateway.md');
    expect(entityTrace.page?.exists).toBe(true);
    expect(entityTrace.allSources).toEqual(['doc:arch-map', 'doc:ownership-2026', 'pr-4177']);

    const deniedTrace = traceWikiProvenance(dir, 'service:secret-vault', {
      principal: { maxClassification: 'internal', scopes: [] },
    });
    expect(deniedTrace.resolvedKind).toBe('denied');
    expect(deniedTrace.allSources).toEqual([]);

    const pageTrace = traceWikiProvenance(dir, 'decisions/drain-fence.md', {
      principal: { maxClassification: 'internal', scopes: [] },
    });
    expect(pageTrace.resolvedKind).toBe('page');
    expect(pageTrace.linkedEntities.map((e) => e.id)).toEqual(['invariant:drain-before-close']);
    expect(pageTrace.allSources).toEqual(['postmortem:2026-12-14', 'pr-5310']);
  });

  it('compiles three-section L1 index preserving Gate 2 bijection, budgets, and zero secret/scoped ledger leakage', () => {
    const dir = makeTempDir('wiki-onto-buildidx-');
    writeWikiWithOntology(dir);

    const built = buildWikiL1IndexMarkdown(dir, { write: true });
    expect(built.written).toBe(true);
    expect(built.lint?.ok).toBe(true);
    expect(built.lines).toBeLessThanOrEqual(200);
    expect(built.bytes).toBeLessThanOrEqual(16 * 1024);
    expect(built.markdown).toContain('## Private Aliases & Grounding');
    expect(built.markdown).toContain('## Active Commitments & Key Decisions');
    expect(built.markdown).toContain('## L2 Domain Pages');
    // Bracketed title properly escaped so Gate 2 passes
    expect(built.markdown).toContain('[\\[Core\\] API Gateway](entities/api-gateway.md)');
    // Unrestricted internal/public ledger entities included
    expect(built.markdown).toContain('invariant:drain-before-close');
    expect(built.markdown).toContain('`apigw`');
    // Secret & ACL-scoped entities NEVER materialized into shared index.md
    expect(built.markdown).not.toContain('secret-vault');
    expect(built.markdown).not.toContain('vault-core');
    expect(built.markdown).not.toContain('personal-focus-rule');
    expect(built.markdown).not.toContain('quiet-hours');
    expect(built.markdown).not.toContain('555-0199-secret');

    // Tight budget truncates optional sections while strictly respecting line/byte caps
    const tight = buildWikiL1IndexMarkdown(dir, { maxLines: 14, maxBytes: 700, write: false });
    expect(tight.lines).toBeLessThanOrEqual(14);
    expect(tight.bytes).toBeLessThanOrEqual(700);
    expect(tight.truncated).toBe(true);
  });

  it('supports CLI query/graph/trace/build-index and blocks build-index --write inside sandboxed sessions', async () => {
    const dir = makeTempDir('wiki-onto-cli-');
    writeWikiWithOntology(dir);

    // Parse checks
    const parsedGraph = parseWikiCommandArgs([
      'graph',
      dir,
      'apigw',
      '--hops',
      '2',
      '--max-classification',
      'public',
      '--json',
    ]);
    expect(parsedGraph.action).toBe('graph');
    if (parsedGraph.action === 'graph') {
      expect(parsedGraph.hops).toBe(2);
      expect(parsedGraph.principal?.maxClassification).toBe('public');
    }

    // Session guard: read-only commands + dry-run build-index are ALLOWED; build-index --write is BLOCKED
    const allowedLogs: string[] = [];
    const codePreview = await runWikiCommand(['build-index', dir, '--json'], {
      isBlockedInSession: true,
      stdout: (line) => allowedLogs.push(line),
    });
    expect(codePreview).toBe(0);
    expect(JSON.parse(allowedLogs[0]!).written).toBe(false);

    const blockedErrs: string[] = [];
    const codeWriteBlocked = await runWikiCommand(['build-index', dir, '--write'], {
      isBlockedInSession: true,
      stderr: (line) => blockedErrs.push(line),
    });
    expect(codeWriteBlocked).toBe(2);
    expect(blockedErrs.join('\n')).toContain(WIKI_SESSION_BLOCKED_ERROR);

    // Host build-index --write succeeds and writes valid index.md
    const hostOut: string[] = [];
    const codeWriteHost = await runWikiCommand(['build-index', dir, '--write', '--json'], {
      isBlockedInSession: false,
      stdout: (line) => hostOut.push(line),
    });
    expect(codeWriteHost).toBe(0);
    const writeJson = JSON.parse(hostOut[0]!);
    expect(writeJson.ok).toBe(true);
    expect(writeJson.written).toBe(true);
    expect(readFileSync(join(dir, 'index.md'), 'utf8')).toContain('## L2 Domain Pages');

    // CLI query / graph / trace in session mode
    const qOut: string[] = [];
    expect(
      await runWikiCommand(['query', dir, '--q', 'alice', '--max-classification', 'public', '--json'], {
        isBlockedInSession: true,
        stdout: (line) => qOut.push(line),
      }),
    ).toBe(0);
    expect(JSON.parse(qOut[0]!).hits[0].entity.redactedFields).toEqual(['phone']);

    const gOut: string[] = [];
    expect(
      await runWikiCommand(['graph', dir, 'apigw', '--hops', '2', '--max-classification', 'public', '--json'], {
        isBlockedInSession: true,
        stdout: (line) => gOut.push(line),
      }),
    ).toBe(0);
    expect(JSON.parse(gOut[0]!).nodes.map((n: { id: string }) => n.id)).not.toContain('service:secret-vault');

    const tOut: string[] = [];
    expect(
      await runWikiCommand(['trace', dir, 'service:api-gateway', '--max-classification', 'public', '--json'], {
        isBlockedInSession: true,
        stdout: (line) => tOut.push(line),
      }),
    ).toBe(0);
    expect(JSON.parse(tOut[0]!).resolvedKind).toBe('entity');
  });

  it('ignores unrelated ledger/ directories without ledger/schema.yaml for 100% backward compatibility', () => {
    const dir = makeTempDir('wiki-onto-unrelated-ledger-');
    initCompiledWiki(dir, { template: 'personal' });

    // An existing wiki with an unrelated ledger/ directory (no schema.yaml) MUST NOT fail Gate 6
    mkdirSync(join(dir, 'ledger'), { recursive: true });
    writeFileSync(join(dir, 'ledger/notes.txt'), 'personal accounting notes\n', 'utf8');
    writeFileSync(join(dir, 'ledger/misc.yaml'), 'items: [1, 2, 3]\n', 'utf8');

    const lint = lintCompiledWiki(dir);
    expect(lint.ok).toBe(true);
    expect(lint.errors).toEqual([]);
    expect(lint.stats.ledgerEntities).toBeUndefined();
    expect(lint.stats.ledgerRelations).toBeUndefined();

    expect(queryWikiOntology(dir, { query: 'items' }).present).toBe(false);
    expect(queryWikiGraph(dir, 'items').present).toBe(false);
  });

  it('scans uppercase .YAML/.YML files in Gate 4/5 and enforces lowercase ledger/schema.yaml policy', () => {
    const dir = makeTempDir('wiki-onto-upper-ext-');
    writeWikiWithOntology(dir);

    // Uppercase .YAML and .YML stray files MUST be scanned by Gate 4 & Gate 5 and warned by Gate 6
    writeFileSync(
      join(dir, 'ledger/stray.YAML'),
      'note: "leaked sk-proj-abcdef1234567890abcdef1234567890"\nchat: "oc_abcdef1234567890abcd"\n',
      'utf8',
    );
    writeFileSync(
      join(dir, 'ledger/extra.YML'),
      'note: "ghp_1234567890abcdefghijklmnopqrstuvwxyz"\n',
      'utf8',
    );

    const lint = lintCompiledWiki(dir);
    expect(lint.ok).toBe(false);
    expect(lint.errors.some((e) => e.startsWith('Gate 4:') && e.includes('ledger/stray.YAML'))).toBe(true);
    expect(lint.errors.some((e) => e.startsWith('Gate 5:') && e.includes('ledger/stray.YAML'))).toBe(true);
    expect(lint.errors.some((e) => e.startsWith('Gate 4:') && e.includes('ledger/extra.YML'))).toBe(true);
    expect(lint.warnings.some((w) => w.includes('ledger/stray.YAML'))).toBe(true);
    expect(lint.warnings.some((w) => w.includes('ledger/extra.YML'))).toBe(true);

    // Case-variant schema filename (SCHEMA.YAML without lowercase schema.yaml) fails Gate 6 cleanly
    const dir2 = makeTempDir('wiki-onto-schema-case-');
    initCompiledWiki(dir2, { template: 'team' });
    mkdirSync(join(dir2, 'ledger'), { recursive: true });
    writeFileSync(
      join(dir2, 'ledger/SCHEMA.YAML'),
      'version: 1\nnote: "sk-proj-1234567890abcdef1234567890"\n',
      'utf8',
    );
    const caseLint = lintCompiledWiki(dir2);
    expect(caseLint.ok).toBe(false);
    expect(caseLint.errors.some((e) => e.includes('must be named lowercase "ledger/schema.yaml"'))).toBe(true);
    expect(caseLint.errors.some((e) => e.startsWith('Gate 4:') && e.includes('ledger/SCHEMA.YAML'))).toBe(true);
  });

  it('fail-closes malformed security labels and refuses build-index --write when Gate 6 has errors', () => {
    const dir = makeTempDir('wiki-onto-failclosed-sec-');
    writeWikiWithOntology(dir);

    // Write a known valid index.md first so we can verify it is preserved on failure
    const initial = buildWikiL1IndexMarkdown(dir, { write: true });
    expect(initial.written).toBe(true);
    const originalIndex = readFileSync(join(dir, 'index.md'), 'utf8');

    // Inject malformed security declarations (acl_scopes as string instead of array; invalid classification)
    writeFileSync(
      join(dir, 'ledger/entities.yaml'),
      [
        'entities:',
        '  - id: decision:malformed-scope',
        '    type: decision',
        '    title: "Malformed Scope Decision"',
        '    fact: "TOP-SECRET-MALFORMED-FACT"',
        '    aliases: ["malformed-alias"]',
        '    security:',
        '      classification: public',
        '      acl_scopes: "team:owner"',
        '  - id: decision:malformed-class',
        '    type: decision',
        '    title: "Malformed Class Decision"',
        '    fact: "TOP-SECRET-BAD-CLASS"',
        '    security:',
        '      classification: super-secret-typo',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(join(dir, 'ledger/relations.yaml'), 'relations: []\n', 'utf8');

    // Scoped principal query MUST fail-closed (0 hits)
    const q = queryWikiOntology(dir, {
      query: 'malformed',
      principal: { maxClassification: 'secret', scopes: ['team:owner'] },
    });
    expect(q.hits).toHaveLength(0);
    expect(q.hiddenByPrincipal).toBe(2);

    // Preview build-index MUST NOT materialize invalid-security entities into shared index markdown
    const preview = buildWikiL1IndexMarkdown(dir, { write: false });
    expect(preview.written).toBe(false);
    expect(preview.markdown).not.toContain('TOP-SECRET-MALFORMED-FACT');
    expect(preview.markdown).not.toContain('TOP-SECRET-BAD-CLASS');
    expect(preview.markdown).not.toContain('malformed-alias');
    expect(preview.errors && preview.errors.length > 0).toBe(true);

    // Write build-index MUST refuse to overwrite index.md when Gate 6 has errors
    const writeAttempt = buildWikiL1IndexMarkdown(dir, { write: true });
    expect(writeAttempt.written).toBe(false);
    expect(writeAttempt.errors && writeAttempt.errors.length > 0).toBe(true);
    expect(readFileSync(join(dir, 'index.md'), 'utf8')).toBe(originalIndex);
  });

  it('refuses to overwrite index.md when Section 3 exceeds capacity budget (201 formal pages)', () => {
    const dir = makeTempDir('wiki-onto-capacity-');
    initCompiledWiki(dir, { template: 'team', now: new Date('2026-12-25T00:00:00Z') });

    // Record sentinel valid index.md before adding 201 formal pages
    const sentinel = readFileSync(join(dir, 'index.md'), 'utf8');

    for (let i = 1; i <= 201; i += 1) {
      const slug = `svc-${String(i).padStart(3, '0')}`;
      writeFileSync(
        join(dir, `entities/${slug}.md`),
        [
          '---',
          `title: "Service ${i}"`,
          'type: entity',
          'updated: 2026-12-25',
          `summary: "Summary for service ${i}"`,
          '---',
          '',
          `# Service ${i}`,
          '',
        ].join('\n'),
        'utf8',
      );
    }

    // Preview mode still returns bounded truncated markdown (<= 200 lines / <= 16 KiB)
    const preview = buildWikiL1IndexMarkdown(dir, { write: false });
    expect(preview.written).toBe(false);
    expect(preview.truncated).toBe(true);
    expect(preview.lines).toBeLessThanOrEqual(200);
    expect(preview.bytes).toBeLessThanOrEqual(16 * 1024);

    // Write mode MUST refuse to overwrite index.md and report capacity error
    const writeAttempt = buildWikiL1IndexMarkdown(dir, { write: true });
    expect(writeAttempt.written).toBe(false);
    expect(writeAttempt.truncated).toBe(true);
    expect(writeAttempt.errors?.some((e) => e.includes('L1 index capacity exceeded'))).toBe(true);
    expect(readFileSync(join(dir, 'index.md'), 'utf8')).toBe(sentinel);
  });

  it('sanitizes Gate 6 error details for scoped principals and prints errors in CLI text mode on exit 1', async () => {
    const dir = makeTempDir('wiki-onto-err-leak-');
    writeWikiWithOntology(dir);

    // Introduce a Gate 6 error on a secret entity so raw diagnostics contain "service:secret-vault" & "vault-core"
    const brokenEntities = readFileSync(join(dir, 'ledger/entities.yaml'), 'utf8').replace(
      '      - "vault-core"',
      '      - "vault-core"\n      - "vault-core"',
    );
    writeFileSync(join(dir, 'ledger/entities.yaml'), brokenEntities, 'utf8');

    // Unrestricted host call keeps full diagnostic details
    const hostQ = queryWikiOntology(dir, { query: 'api' });
    expect(hostQ.errors.some((e) => e.includes('service:secret-vault'))).toBe(true);

    // Scoped principal calls MUST NOT leak hidden entity ID or alias through errors
    const pubPrincipal = { maxClassification: 'public' as const, scopes: [] as string[] };
    const pubQ = queryWikiOntology(dir, { query: 'api', principal: pubPrincipal });
    expect(pubQ.errors.length).toBeGreaterThan(0);
    expect(pubQ.errors.join('\n')).not.toContain('secret-vault');
    expect(pubQ.errors.join('\n')).not.toContain('vault-core');

    const pubG = queryWikiGraph(dir, 'apigw', { principal: pubPrincipal });
    expect(pubG.errors.length).toBeGreaterThan(0);
    expect(pubG.errors.join('\n')).not.toContain('secret-vault');

    const pubT = traceWikiProvenance(dir, 'service:secret-vault', { principal: pubPrincipal });
    expect(pubT.resolvedKind).toBe('denied');
    expect(pubT.errors.length).toBeGreaterThan(0);
    expect(pubT.errors.join('\n')).not.toContain('secret-vault');

    // CLI text mode exits 1 AND prints visible error + lint hint for query, graph, trace, and build-index --write
    for (const argv of [
      ['query', dir, '--q', 'api'],
      ['graph', dir, 'apigw'],
      ['trace', dir, 'service:api-gateway'],
      ['build-index', dir, '--write'],
    ]) {
      const out: string[] = [];
      const code = await runWikiCommand(argv, { stdout: (line) => out.push(line) });
      expect(code).toBe(1);
      const rendered = out.join('\n');
      expect(rendered).toContain('ERROR:');
      expect(rendered).toContain('botmux wiki lint');
    }
  });

  it('keeps Gate 4/5 YAML scanning active when no top-level schema enables Gate 6', () => {
    const dir = makeTempDir('wiki-onto-scan-without-schema-');
    initCompiledWiki(dir, { template: 'personal' });
    mkdirSync(join(dir, 'ledger/nested'), { recursive: true });
    const yamlPaths = ['ledger/notes.YAML', 'ledger/nested/schema.yaml'];
    for (const relPath of yamlPaths) {
      writeFileSync(
        join(dir, relPath),
        'note: "sk-proj-1234567890abcdef1234567890"\nchat: "oc_1234567890abcdef1234"\n',
        'utf8',
      );
    }

    const lint = lintCompiledWiki(dir);
    expect(lint.ok).toBe(false);
    for (const relPath of yamlPaths) {
      expect(lint.errors.some((error) => error.startsWith('Gate 4:') && error.includes(relPath))).toBe(true);
      expect(lint.errors.some((error) => error.startsWith('Gate 5:') && error.includes(relPath))).toBe(true);
    }
    expect(lint.errors.some((error) => error.startsWith('Gate 6:'))).toBe(false);
    expect(lint.stats.ledgerEntities).toBeUndefined();
    expect(lint.stats.ledgerRelations).toBeUndefined();
    expect(queryWikiOntology(dir).present).toBe(false);
  });

  it('preflights Gate 4/5 on the candidate index before replacing a valid index', () => {
    const dir = makeTempDir('wiki-onto-candidate-secret-preflight-');
    writeWikiWithOntology(dir);
    const originalIndex = readFileSync(join(dir, 'index.md'), 'utf8');
    writeFileSync(
      join(dir, 'ledger/entities.yaml'),
      [
        '',
        '  - id: decision:candidate-secret',
        '    type: decision',
        '    title: "Candidate Secret"',
        '    fact: "sk-proj-1234567890abcdef1234567890 oc_1234567890abcdef1234"',
        '    security:',
        '      classification: internal',
        '',
      ].join('\n'),
      { encoding: 'utf8', flag: 'a' },
    );

    const result = buildWikiL1IndexMarkdown(dir, { write: true });
    expect(result.written).toBe(false);
    expect(result.errors?.some((error) => error.startsWith('Gate 4:') && error.includes('index.md'))).toBe(true);
    expect(result.errors?.some((error) => error.startsWith('Gate 5:') && error.includes('index.md'))).toBe(true);
    expect(result.lint?.ok).toBe(false);
    expect(readFileSync(join(dir, 'index.md'), 'utf8')).toBe(originalIndex);
  });

  it('fails closed for hidden supersession targets when a restricted projection lacks a visibility set', () => {
    const entity = {
      id: 'service:old-public',
      type: 'service',
      title: 'Old Public Service',
      aliases: [],
      status: 'superseded' as const,
      supersededBy: 'service:secret-successor',
      sources: [],
      props: {},
      security: { classification: 'public' as const, aclScopes: [], fieldOverrides: {}, valid: true },
      sourceFile: 'ledger/entities.yaml',
    };
    const principal = { maxClassification: 'public' as const, scopes: [] as string[] };

    const withoutVisibilitySet = projectOntologyEntityForPrincipal(entity, principal);
    expect(withoutVisibilitySet?.supersededBy).toBeUndefined();
    const withVisibleTarget = projectOntologyEntityForPrincipal(entity, principal, new Set(['service:secret-successor']));
    expect(withVisibleTarget?.supersededBy).toBe('service:secret-successor');
  });

  it('round-trips URI-significant formal-page filenames through the generated index and Gate 2/3', () => {
    const dir = makeTempDir('wiki-onto-uri-filenames-');
    initCompiledWiki(dir, { template: 'personal' });
    const relPaths = ['decisions/100%25.md', 'decisions/a#b.md', 'decisions/a b(c).md'];
    for (const relPath of relPaths) {
      writeFileSync(
        join(dir, relPath),
        [
          '---',
          `title: "${relPath}"`,
          'type: decision',
          'updated: 2026-12-25',
          'summary: "URI filename round-trip"',
          '---',
          '',
          '# URI filename',
          '',
        ].join('\n'),
        'utf8',
      );
    }

    const result = buildWikiL1IndexMarkdown(dir, { write: true });
    expect(result.written).toBe(true);
    expect(result.lint?.ok).toBe(true);
    expect(lintCompiledWiki(dir).ok).toBe(true);
  });

  it('marks graph output truncated when non-exact seed resolution drops matching entities', () => {
    const dir = makeTempDir('wiki-onto-seed-truncation-');
    writeWikiWithOntology(dir);
    writeFileSync(
      join(dir, 'ledger/entities.yaml'),
      [
        'entities:',
        '  - id: service:foo-a',
        '    type: service',
        '    title: "Foo A"',
        '  - id: service:foo-b',
        '    type: service',
        '    title: "Foo B"',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(join(dir, 'ledger/relations.yaml'), 'relations: []\n', 'utf8');

    const graph = queryWikiGraph(dir, 'foo', { maxNodes: 1 });
    expect(graph.seeds).toHaveLength(1);
    expect(graph.nodes).toHaveLength(1);
    expect(graph.truncated).toBe(true);
  });

  it('continues BFS from retained seeds when only seed selection is truncated', () => {
    const dir = makeTempDir('wiki-onto-seed-bfs-truncation-');
    writeWikiWithOntology(dir);
    writeFileSync(
      join(dir, 'ledger/entities.yaml'),
      [
        'entities:',
        ...Array.from({ length: 6 }, (_, i) => `  - { id: service:foo-${i}, type: service, title: "Foo ${i}" }`),
        ...Array.from({ length: 3 }, (_, i) => `  - { id: service:neighbor-${i}, type: service, title: "Neighbor ${i}" }`),
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(dir, 'ledger/relations.yaml'),
      [
        'relations:',
        ...Array.from({ length: 3 }, (_, i) => `  - { s: service:foo-${i}, r: owns, t: service:neighbor-${i} }`),
        '',
      ].join('\n'),
      'utf8',
    );

    const graph = queryWikiGraph(dir, 'foo', { hops: 1, maxNodes: 9, maxEdges: 20 });
    expect(graph.seeds).toHaveLength(5);
    expect(graph.nodes).toHaveLength(8);
    expect(graph.edges).toHaveLength(3);
    expect(graph.nodes.map((node) => node.id)).toEqual(expect.arrayContaining([
      'service:neighbor-0',
      'service:neighbor-1',
      'service:neighbor-2',
    ]));
    expect(graph.truncated).toBe(true);
  });

  it('distinguishes an existing but oversized formal page from a missing trace target', () => {
    const dir = makeTempDir('wiki-onto-large-trace-page-');
    writeWikiWithOntology(dir);
    writeFileSync(
      join(dir, 'decisions/large.md'),
      [
        '---',
        'title: "Large Decision"',
        'type: decision',
        'updated: 2026-12-25',
        'summary: "Existing page over the bounded trace read budget"',
        '---',
        '',
        'x'.repeat(256 * 1024),
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(dir, 'ledger/entities.yaml'),
      [
        '',
        '  - id: decision:large',
        '    type: decision',
        '    title: "Large Decision"',
        '    page: decisions/large.md',
        '',
      ].join('\n'),
      { encoding: 'utf8', flag: 'a' },
    );

    const direct = traceWikiProvenance(dir, 'decisions/large.md');
    expect(direct.resolvedKind).toBe('page');
    expect(direct.page?.exists).toBe(true);
    expect(direct.page?.readError).toBeDefined();
    expect(direct.errors.length).toBeGreaterThan(0);

    const viaEntity = traceWikiProvenance(dir, 'decision:large');
    expect(viaEntity.resolvedKind).toBe('entity');
    expect(viaEntity.page?.exists).toBe(true);
    expect(viaEntity.page?.readError).toBeDefined();
    expect(viaEntity.errors.length).toBeGreaterThan(0);

    expect(traceWikiProvenance(dir, 'decisions/missing.md').resolvedKind).toBe('not_found');
  });
});

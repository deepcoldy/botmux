import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import type { BotConfig } from '../src/bot-registry.js';
import { normalizeOncallSelfImprovementConfig } from '../src/services/oncall-improvement/policy.js';
import { createOncallImprovementRuntime } from '../src/services/oncall-improvement/runtime.js';
import { processSkillPublications } from '../src/services/oncall-improvement/skill-publication.js';
import { recordOncallSkillPublication } from '../src/services/oncall-trace.js';
import { hashTraceSkill } from '../src/services/oncall-trace-skills.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { ImprovementStore, sha256, type ImprovementProposal, type ImprovementResultNotice } from '../src/services/oncall-improvement/store.js';

const appId = 'cli_fixture';
const owner = 'ou_fixture';
/** Bounded wait budget for real `/bin/sh` registry lookup/publish subprocesses
 *  and disk state transitions under heavy CI shard load (#5861). */
const PUBLICATION_WAIT_OPTS = { timeout: 10_000, interval: 25 } as const;
const initial = `---
name: my-skill
description: Example checklist
metadata:
  version: 1.2.3
  source: { registry: example-registry, name: my-skill, baseVersion: 1.2.3 }
  category: example
---
Original checklist
`;
const applied = initial.replace('Original checklist', 'Updated checklist');

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'skill-publication-test-'))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function setup(options: { latest?: string; fail?: boolean; enabled?: boolean; source?: boolean; subdir?: string } = {}) {
  const workspace = join(root, 'workspace');
  const path = join(workspace, options.subdir ?? '.botmux/skills', 'my-skill', 'SKILL.md');
  const traceDir = join(root, 'trace');
  const stateDir = join(root, 'state');
  const published = join(root, 'published.md');
  const calls = join(root, 'calls');
  const checked = join(root, 'checked');
  const entered = join(root, 'entered');
  const release = join(root, 'release');
  const latest = join(root, 'latest');
  const holdPublish = join(root, 'hold-publish');
  const releasePublish = join(root, 'release-publish');
  const publisher = join(root, 'publish.sh');
  const lookup = join(root, 'latest.sh');
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(traceDir);
  writeFileSync(latest, options.latest ?? '1.2.3');
  const before = options.source === false ? '---\nname: my-skill\n---\nOriginal checklist\n' : initial;
  const after = before.replace('Original checklist', 'Updated checklist');
  writeFileSync(path, before);
  writeFileSync(join(dirname(path), 'example.txt'), 'Example asset');
  writeFileSync(join(dirname(path), 'example.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(lookup, `test "$1" = my-skill || exit 1
printf queried > "$3"
while test -f "$4" && ! test -f "$5"; do sleep 0.02; done
cat "$2"
`);
  writeFileSync(publisher, `test "$1" = my-skill && test "$2" = 1.2.3 && test "$3" = 1.2.4 || exit 2
printf x >> "$6"
test "$8" != fail || { printf 'EXAMPLE_PRIVATE_OUTPUT' >&2; exit 1; }
test "$(cat "$7")" = "$2" || exit 3
test "$(cat "$4/example.txt")" = 'Example asset' && test -x "$4/example.sh" || exit 4
test ! -e "$4/SKILL.md.lock" && test ! -e "$4/example.123.0123abcd.tmp" && test ! -e "$4/.botmux-stale-claim-example" || exit 5
while test -f "$9" && ! test -f "\${10}"; do sleep 0.02; done
cat "$4/SKILL.md" > "$5"
printf %s "$3" > "$7"
`);
  const notice: ImprovementResultNotice[] = [];
  const registries = options.enabled === false ? {} : {
    'example-registry': {
      latest: ['/bin/sh', lookup, '{name}', latest, checked, entered, release],
      publish: ['/bin/sh', publisher, '{name}', '{baseVersion}', '{version}', '{directory}', published, calls, latest,
        options.fail ? 'fail' : 'success', holdPublish, releasePublish],
    },
  };
  const settings = normalizeOncallSelfImprovementConfig({
    enabled: true, time: '09:00', timezone: 'UTC', teamRole: false, skillPaths: [path], skillRegistries: registries,
  })!;
  const bot = { larkAppId: appId, defaultOncall: { enabled: true, workingDir: workspace, traceDir, since: 1 },
    oncallSelfImprovement: settings } as BotConfig;
  const now = () => Date.parse('2026-05-01T00:00:00Z');
  const store = new ImprovementStore(stateDir, appId, now);
  const create = () => createOncallImprovementRuntime(appId, stateDir, {
    bot: () => bot, owner: () => owner, groups: () => [], sessions: () => [], now,
    credential: async () => ({ readiness: { state: 'ready', source: 'local', checkedAt: now() } }),
    collect: async () => { throw new Error('unexpected_collect'); },
    analyzer: () => { throw new Error('unexpected_analyzer'); },
    notify: async () => 'message', pair: async () => 'pair',
    notifyResult: async (result, beforeWrite) => { beforeWrite(); notice.push(result); },
  });
  const runtime = create();
  runtime.configChanged();
  const proposal: ImprovementProposal = {
    id: 'example-proposal', version: 'example-version', nonce: 'example-nonce', epoch: store.read().configEpoch,
    owner, createdAt: now(), state: 'pending',
    coverage: { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false },
    edits: [{ targetId: 'example-edit', content: after, rationale: 'Clarify the checklist', diff: '', evidenceIds: [],
      target: { kind: 'skill', path, oldSha256: sha256(before) } }],
    notification: { state: 'sent' }, evidence: [],
  };
  store.transaction(state => { store.addProposal(state, proposal); return { value: undefined }; });
  const approve = () => expect(runtime.decide({ id: proposal.id, version: proposal.version, owner, decision: 'approve' })).toBe('approved');
  const checkResult = async (status: string) => {
    await vi.waitFor(() => {
      expect(store.readProposal(proposal.id)?.publications?.[0]?.status).toBe(status);
      expect(store.readProposal(proposal.id)?.publicationTracePending).toBeUndefined();
    }, PUBLICATION_WAIT_OPTS);
    const directory = join(traceDir, 'improvements');
    const files = readdirSync(directory);
    expect(files).toHaveLength(1);
    return JSON.parse(readFileSync(join(directory, files[0]!), 'utf8'));
  };
  return { path, published, calls, checked, entered, release, holdPublish, releasePublish, bot, runtime, create, proposal, store, notice, approve, checkResult, after };
}

it('publishes a staged directory once, records a receipt and rolls back the local version', async () => {
  const f = setup();
  f.approve();
  f.runtime.processApplies();
  await f.runtime.tick();
  expect(await f.checkResult('published')).toMatchObject({
    type: 'oncall_skill_publication', proposalId: f.proposal.id,
    publications: [{ name: 'my-skill', version: '1.2.4', status: 'published' }],
  });
  const local = readFileSync(f.path, 'utf8');
  expect(readFileSync(f.published, 'utf8')).toBe(local);
  expect(parse(local.split('---')[1]!).metadata).toMatchObject({
    version: '1.2.4', source: { baseVersion: '1.2.4' }, category: 'example',
  });
  expect(local.split('---')[2]).toBe('\nUpdated checklist\n');
  await f.runtime.tick();
  expect(readFileSync(f.calls, 'utf8')).toBe('x');
  expect(f.runtime.rollback(f.proposal.id, owner, f.proposal.version)).toBe(true);
  expect(readFileSync(f.path, 'utf8')).toBe(initial);
  expect(readFileSync(f.published, 'utf8')).toBe(local);
}, 20_000);

it.each([
  [{ latest: '1.2.9' }, 'source_updated', '1.2.9'],
  [{ latest: 'not a version' }, 'failed', undefined],
  [{ fail: true }, 'failed', undefined],
] as const)('keeps local changes and queues a notice when the registry cannot publish (%j)', async (options, status, version) => {
  const f = setup(options);
  f.approve();
  await f.runtime.tick();
  const trace = await f.checkResult(status);
  expect(trace.publications[0]).toMatchObject({ status, baseVersion: '1.2.3', version: '1.2.4' });
  expect(trace.publications[0].latestVersion).toBe(version);
  expect(JSON.stringify(trace)).not.toContain('EXAMPLE_PRIVATE_OUTPUT');
  expect(readFileSync(f.path, 'utf8')).toBe(applied);
  expect(existsSync(f.published)).toBe(false);
  expect(existsSync(f.calls)).toBe('fail' in options);
  await vi.waitFor(
    () => expect(f.notice).toEqual([expect.objectContaining({ publication: expect.objectContaining({ status }) })]),
    PUBLICATION_WAIT_OPTS,
  );
}, 20_000);

it.each([{ enabled: false }, { source: false }, { subdir: '.agents/skills' }])('applies locally without invoking the registry (%j)', async options => {
  const f = setup(options);
  f.approve();
  await f.runtime.tick();
  expect(f.store.readProposal(f.proposal.id)).toMatchObject({ state: 'applied' });
  expect(f.store.readProposal(f.proposal.id)?.publications).toBeUndefined();
  expect(existsSync(f.checked)).toBe(false);
  expect(readFileSync(f.path, 'utf8')).toBe(f.after);
});

it.each(['rollback', 'disable'] as const)('honors %s while a latest-version query is outstanding', async action => {
  const f = setup();
  writeFileSync(f.entered, '');
  f.approve();
  f.runtime.processApplies();
  try {
    await vi.waitFor(() => expect(existsSync(f.checked)).toBe(true), PUBLICATION_WAIT_OPTS);
    if (action === 'rollback') expect(f.runtime.rollback(f.proposal.id, owner, f.proposal.version)).toBe(true);
    else f.bot.oncallSelfImprovement!.enabled = false;
    await f.runtime.tick();
  } finally { writeFileSync(f.release, ''); }
  await f.checkResult('canceled');
  expect(existsSync(f.calls)).toBe(false);
  expect(readFileSync(f.path, 'utf8')).toBe(action === 'rollback' ? initial : applied);
}, 20_000);

it('recovers an interrupted dispatch without replaying the external write', async () => {
  const f = setup();
  f.approve();
  f.runtime.processApplies();
  f.runtime.stop();
  f.store.transaction(state => {
    state.proposals[0]!.publications![0]!.status = 'publishing';
    return { value: undefined };
  });
  const restarted = f.create();
  await vi.waitFor(async () => {
    await restarted.tick();
    expect(f.store.readProposal(f.proposal.id)?.publications?.[0]?.status).toBe('interrupted');
  }, PUBLICATION_WAIT_OPTS);
  expect(existsSync(f.calls)).toBe(false);
  expect(readFileSync(f.path, 'utf8')).toBe(applied);
}, 20_000);

it('excludes BotMux lock and write artifacts from the published directory', async () => {
  const f = setup();
  writeFileSync(f.entered, '');
  for (const file of ['example.123.0123abcd.tmp', '.botmux-stale-claim-example']) {
    writeFileSync(join(dirname(f.path), file), 'temporary data');
  }
  f.approve();
  f.runtime.processApplies();
  try {
    await vi.waitFor(() => expect(existsSync(f.checked)).toBe(true), PUBLICATION_WAIT_OPTS);
    await withFileLock(f.path, async () => {
      writeFileSync(f.release, '');
      await vi.waitFor(() => expect(existsSync(f.published)).toBe(true), PUBLICATION_WAIT_OPTS);
    });
  } finally { writeFileSync(f.release, ''); }
  await vi.waitFor(async () => {
    await f.runtime.tick();
    expect(f.store.readProposal(f.proposal.id)?.publications?.[0]?.status).toBe('published');
  }, PUBLICATION_WAIT_OPTS);
  expect(readFileSync(f.calls, 'utf8')).toBe('x');
}, 20_000);

it('reports changed supporting files and writes a receipt even after newer proposals arrive', async () => {
  const f = setup();
  writeFileSync(f.holdPublish, '');
  f.approve();
  f.runtime.processApplies();
  try {
    await vi.waitFor(() => expect(existsSync(f.calls)).toBe(true), PUBLICATION_WAIT_OPTS);
    expect(f.runtime.rollback(f.proposal.id, owner, f.proposal.version)).toBe(false);
    writeFileSync(join(dirname(f.path), 'example.txt'), 'Manual edit');
    f.store.transaction(state => {
      for (let i = 0; i < 60; i++) {
        f.store.addProposal(state, { ...f.proposal, id: `later-${i}`, state: 'rejected' });
      }
      return { value: undefined };
    });
  } finally { writeFileSync(f.releasePublish, ''); }
  expect(await f.checkResult('local_changed')).toMatchObject({ publications: [{ version: '1.2.4', status: 'local_changed' }] });
  expect(readFileSync(f.path, 'utf8')).toBe(applied);
  expect(readFileSync(f.published, 'utf8')).toContain('version: 1.2.4');
}, 20_000);

it('validates registry templates at config admission', () => {
  const cfg = setup().bot.oncallSelfImprovement!;
  expect(cfg.skillRegistries?.['example-registry']?.latest).toContain('{name}');
  const invalid = (publish: string[]) => ({
    ...cfg, skillRegistries: { 'example-registry': { ...cfg.skillRegistries?.['example-registry'], publish } },
  });
  expect(() => normalizeOncallSelfImprovementConfig(invalid(['publish', '{name}', '{directory}', '{baseVersion}', '{version}']))).toThrow('invalid_skill_registries');
  expect(() => normalizeOncallSelfImprovementConfig(invalid(['/example/publish', '{name}', '{directory}', '{version}']))).toThrow('invalid_skill_registries');
});

// Mirror skill-publication.snapshotDirectory's companion digest so a durable
// 'syncing' job can be replayed against the real on-disk companion set.
function companionShaOf(skillPath: string): string {
  const contents = new Map<string, Buffer>();
  const executableFiles = new Set<string>();
  const hash = hashTraceSkill('my-skill', skillPath, undefined, contents, { executableFiles, skip: () => false });
  if (!('dirSha256' in hash)) throw new Error('companion hash unavailable');
  const companions = createHash('sha256');
  for (const [name, bytes] of contents) {
    if (name !== 'SKILL.md') {
      companions.update(JSON.stringify([name, bytes.length, executableFiles.has(name)]) + '\0').update(bytes);
    }
  }
  return companions.digest('hex');
}

it.each(['matching package', 'companion drift after rename'] as const)('resumes a durable syncing job with %s without replaying publish', async scenario => {
  const f = setup();
  // The applied content is on disk (the apply step would have written it).
  writeFileSync(f.path, f.after);
  const companionSha256 = companionShaOf(f.path);
  const snapshot = {
    file: { kind: 'skill' as const, path: f.path },
    before: { bytes: Buffer.from(initial).toString('base64'), mode: 0o644 },
    after: { bytes: Buffer.from(f.after).toString('base64'), mode: 0o644 },
    expectedNewSha256: sha256(f.after),
  };
  f.store.transaction(state => {
    const proposal = state.proposals.find(p => p.id === f.proposal.id)!;
    // Snapshots live in the proposal-details sidecar; persist through the same
    // channel applyImprovement uses so readProposal hydrates them.
    f.store.saveSnapshots(proposal, [snapshot]);
    proposal.state = 'applied';
    proposal.publications = [{
      targetId: 'example-edit', registry: 'example-registry', name: 'my-skill',
      baseVersion: '1.2.3', version: '1.2.4', status: 'syncing', companionSha256,
    }];
    return { value: undefined };
  });
  const drifted = scenario === 'companion drift after rename';
  if (drifted) {
    writeFileSync(f.path, f.after.replaceAll('1.2.3', '1.2.4'));
    writeFileSync(join(dirname(f.path), 'example.txt'), 'Manual edit after the local rename');
  }
  await processSkillPublications({ store: f.store, current: () => undefined, trace: () => true }, f.proposal.id);
  expect(f.store.readProposal(f.proposal.id)?.publications?.[0]?.status).toBe(drifted ? 'local_changed' : 'published');
  expect(f.store.read().resultNotices?.map(notice => notice.publication?.status) ?? []).toEqual(drifted ? ['local_changed'] : []);
  const local = readFileSync(f.path, 'utf8');
  expect(parse(local.split('---')[1]!).metadata).toMatchObject({ version: '1.2.4', source: { baseVersion: '1.2.4' } });
  // Resuming the sync must never invoke the publish command again.
  expect(existsSync(f.calls)).toBe(false);
});


it('writes a publication receipt through the non-Linux filesystem path', () => {
  const f = setup();
  const proposal: ImprovementProposal = {
    ...f.proposal, state: 'applied',
    publications: [{ targetId: 'example-edit', registry: 'example-registry', name: 'my-skill',
      baseVersion: '1.2.3', version: '1.2.4', status: 'published' }],
  };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    expect(recordOncallSkillPublication(f.bot, proposal)).toBe(true);
  } finally { Object.defineProperty(process, 'platform', platform); }
  const directory = join(f.bot.defaultOncall!.traceDir!, 'improvements');
  const files = readdirSync(directory);
  expect(files).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(directory, files[0]!), 'utf8'))).toMatchObject({
    proposalId: f.proposal.id, publications: [{ status: 'published', version: '1.2.4' }],
  });
});

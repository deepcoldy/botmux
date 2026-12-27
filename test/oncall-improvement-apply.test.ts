import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerBot, type BotConfig } from '../src/bot-registry.js';
import { readTeamRoleStrict, teamRolePaths, updateTeamRole } from '../src/core/role-resolver.js';
import { applyImprovement, improvementSkillCandidates, readImprovementTargets, recoverImprovement, rollbackImprovement } from '../src/services/oncall-improvement/apply.js';
import { createOncallImprovementRuntime, getOncallImprovementRuntime, saveOncallImprovementConfig, startOncallImprovement } from '../src/services/oncall-improvement/runtime.js';
import { ImprovementStore, sha256, type ImprovementProposal } from '../src/services/oncall-improvement/store.js';
import { FileLockTimeoutError, withFileLockSync } from '../src/utils/file-lock.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const appId = 'cli_test';
let dataDir: string, skills: string[], store: ImprovementStore;
const options = () => ({ appId, dataDir, store, current: () => true, allowedSkills: () => new Set(skills) });
const owner = 'ou_owner';

function seedProposal(newMode: 'once' | 'compact' = 'once'): ImprovementProposal {
  const proposal: ImprovementProposal = { id: 'test', version: 'version', nonce: 'nonce', epoch: 1, owner,
    createdAt: Date.now(), state: 'approved', coverage: { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false },
    evidence: [], notification: { state: 'pending' }, edits: [
      { targetId: 'team-role', content: 'Revised role', rationale: 'Context', diff: '', evidenceIds: [],
        target: { kind: 'role', oldRole: 'Original role', oldMode: 'every', newMode } },
      ...skills.map((path, n) => ({ targetId: String(n), content: 'Revised skill', rationale: 'Context', diff: '',
        evidenceIds: [], target: { kind: 'skill' as const, path, oldSha256: sha256('Original skill') } })),
    ] };
  store.transaction(state => { state.configEpoch = 1; store.addProposal(state, proposal); return { value: undefined }; });
  return proposal;
}

beforeEach(() => {
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-apply-')));
  skills = ['one', 'two'].map(name => {
    const folder = join(dataDir, 'repo', '.agents', 'skills', name);
    mkdirSync(folder, { recursive: true });
    const file = join(folder, 'SKILL.md');
    writeFileSync(file, 'Original skill', { mode: 0o640 });
    return file;
  });
  store = new ImprovementStore(dataDir, appId);
  updateTeamRole(appId, { role: 'Original role', injectMode: 'every' }, undefined, dataDir);
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

it('shares conditional mode and role writes with the existing manual writer', () => {
  const expected = readTeamRoleStrict(appId, dataDir);
  updateTeamRole(appId, { injectMode: 'once' }, undefined, dataDir);
  expect(updateTeamRole(appId, { role: 'Stale text' }, expected, dataDir)).toBeNull();
  expect(readTeamRoleStrict(appId, dataDir)).toEqual({ role: 'Original role', injectMode: 'once' });
});

it('checks all targets before the first write and refuses symlinks', () => {
  const p = seedProposal();
  writeFileSync(skills[1]!, 'Human edit');
  applyImprovement(options(), p.id);
  expect(readTeamRoleStrict(appId, dataDir).role).toBe('Original role');
  expect(readFileSync(skills[0]!, 'utf8')).toBe('Original skill');
  expect(store.read().proposals[0]?.state).toBe('conflict');
  const aliasDir = join(dataDir, 'alias');
  symlinkSync(join(dataDir, 'repo', '.agents', 'skills', 'one'), aliasDir);
  expect(() => readImprovementTargets(appId, dataDir, false, [join(aliasDir, 'SKILL.md')])).toThrow('invalid_skill_path');
});

it('discovers canonical skills through a symlinked workspace ancestor and rejects links inside skill roots', () => {
  const ancestor = join(dataDir, 'workspace-alias');
  symlinkSync(dataDir, ancestor);
  const workspace = join(dataDir, 'repo');
  const root = join(workspace, '.agents', 'skills');
  const outside = join(dataDir, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'SKILL.md'), 'Outside this workspace');
  symlinkSync(outside, join(root, 'outside-link'));
  symlinkSync(join(root, 'one'), join(root, 'duplicate-link'));
  const internal = join(root, 'leaf-link');
  mkdirSync(internal);
  writeFileSync(join(internal, 'body.md'), 'This is a link target');
  symlinkSync(join(internal, 'body.md'), join(internal, 'SKILL.md'));
  const candidates = improvementSkillCandidates(join(ancestor, 'repo'));
  expect(candidates.map(candidate => candidate.path).sort()).toEqual([...skills].sort());
  expect(improvementSkillCandidates(join(ancestor, 'unavailable'))).toEqual([]);

  // Project-level .claude/skills and .codex/skills are also discovered while keeping symlink rejection.
  const codexSkillDir = join(workspace, '.codex', 'skills', 'oncall-triage');
  mkdirSync(codexSkillDir, { recursive: true });
  const codexSkillPath = join(codexSkillDir, 'SKILL.md');
  writeFileSync(codexSkillPath, '---\nname: oncall-triage\n---\nTriage steps');
  symlinkSync(outside, join(workspace, '.codex', 'skills', 'outside-codex-link'));
  const claudeSkillDir = join(workspace, '.claude', 'skills', 'incident-checklist');
  mkdirSync(claudeSkillDir, { recursive: true });
  const claudeSkillPath = join(claudeSkillDir, 'SKILL.md');
  writeFileSync(claudeSkillPath, 'Checklist');

  const expandedProject = improvementSkillCandidates(join(ancestor, 'repo'));
  expect(expandedProject.map(candidate => candidate.path).sort()).toEqual([...skills, codexSkillPath, claudeSkillPath].sort());
});

it('rejects a project skill root that is itself a symlink out of the workspace', () => {
  const workspace = join(dataDir, 'linked-root-workspace');
  const outsideRoot = join(dataDir, 'outside-root');
  mkdirSync(join(workspace, '.agents'), { recursive: true });
  mkdirSync(join(outsideRoot, 'runbook'), { recursive: true });
  writeFileSync(join(outsideRoot, 'runbook', 'SKILL.md'), 'Outside the project');
  symlinkSync(outsideRoot, join(workspace, '.agents', 'skills'), 'dir');

  expect(improvementSkillCandidates(workspace)).toEqual([]);
});

it('discovers canonical user-level skills when includeUserSkills is enabled and keeps symlink rejection', () => {
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-user-skills-')));
  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    const agentsSkillDir = join(fakeHome, '.agents', 'skills', 'vca-meeting-summary-ai');
    mkdirSync(agentsSkillDir, { recursive: true });
    const agentsSkillPath = join(agentsSkillDir, 'SKILL.md');
    writeFileSync(agentsSkillPath, '---\nname: vca-meeting-summary-ai\n---\nSummary runbook');

    const codexSkillDir = join(fakeHome, '.codex', 'skills', 'bytehealth');
    mkdirSync(codexSkillDir, { recursive: true });
    const codexSkillPath = join(codexSkillDir, 'SKILL.md');
    writeFileSync(codexSkillPath, 'Health check');

    // Symlink inside ~/.codex/skills pointing to ~/.agents/skills must not duplicate or bypass symlink check.
    symlinkSync(agentsSkillDir, join(fakeHome, '.codex', 'skills', 'vca-meeting-summary-ai'));
    const outsideDir = join(fakeHome, 'outside-skill');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'SKILL.md'), 'Outside');
    symlinkSync(outsideDir, join(fakeHome, '.agents', 'skills', 'outside-link'));

    const found = improvementSkillCandidates(join(dataDir, 'repo'), { cliId: 'codex', includeUserSkills: true });
    const byPath = new Map(found.map(item => [item.path, item]));
    expect(byPath.get(agentsSkillPath)).toMatchObject({ name: 'vca-meeting-summary-ai', scope: 'user' });
    expect(byPath.get(codexSkillPath)).toMatchObject({ name: 'bytehealth', scope: 'user' });
    expect(byPath.has(join(outsideDir, 'SKILL.md'))).toBe(false);
    expect(found.filter(item => item.name === 'vca-meeting-summary-ai')).toHaveLength(1);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

it.each(['once', 'compact'] as const)('applies a complete %s batch then reverse-CAS preserves post-approval human edits', mode => {
  const p = seedProposal(mode);
  const originalMode = statSync(teamRolePaths(appId, dataDir).role).mode & 0o777;
  applyImprovement(options(), p.id);
  expect(readTeamRoleStrict(appId, dataDir)).toEqual({ role: 'Revised role', injectMode: mode });
  expect(store.readProposal(p.id)?.snapshots?.map(s => s.before?.mode)).toEqual([originalMode, undefined, 0o640, 0o640]);
  writeFileSync(skills[1]!, 'Later human edit');
  expect(rollbackImprovement({ ...options(), current: () => false }, p.id, owner, p.version)).toBe(true);
  expect(readTeamRoleStrict(appId, dataDir)).toEqual({ role: 'Original role', injectMode: 'every' });
  expect(readFileSync(skills[0]!, 'utf8')).toBe('Original skill');
  expect(readFileSync(skills[1]!, 'utf8')).toBe('Later human edit');
  expect(store.read().proposals[0]?.state).toBe('conflict');
});

it.each([0, 1, 2, 3])('recovers a real interruption at batch write %s', async point => {
  const p = seedProposal();
  const child = spawnTsEvalWithRepoImports(`
    import { ImprovementStore } from './src/services/oncall-improvement/store.js';
    import { applyImprovement } from './src/services/oncall-improvement/apply.js';
    const { dataDir, appId, skills, point } = JSON.parse(process.env.ONCALL_TEST_CRASH_ARGS);
    applyImprovement({
      appId, dataDir, store: new ImprovementStore(dataDir, appId), current: () => true,
      allowedSkills: () => new Set(skills), afterWrite: index => { if (index === point) process.exit(37); },
    }, 'test');
  `, { env: { ...process.env, ONCALL_TEST_CRASH_ARGS: JSON.stringify({ dataDir, appId, skills, point }) } });
  let stderr = '';
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  const [exitCode] = await once(child, 'close');
  expect(exitCode, stderr).toBe(37);
  expect(store.read().proposals[0]?.state).toBe('applying');
  expect(store.readProposal(p.id)?.snapshots).toHaveLength(4);
  recoverImprovement(options(), p.id);
  expect(store.read().proposals[0]?.state).toBe('rolled_back');
  expect(readTeamRoleStrict(appId, dataDir)).toEqual({ role: 'Original role', injectMode: 'every' });
  expect(skills.map(path => readFileSync(path, 'utf8'))).toEqual(['Original skill', 'Original skill']);
}, 15_000);

it('compensates completed writes if Oncall is paused during the batch', () => {
  const p = seedProposal();
  let active = true;
  applyImprovement({ ...options(), current: () => active, afterWrite: index => {
    if (index === 1) active = false;
  } }, p.id);
  expect(readTeamRoleStrict(appId, dataDir)).toEqual({ role: 'Original role', injectMode: 'every' });
  expect(skills.map(path => readFileSync(path, 'utf8'))).toEqual(['Original skill', 'Original skill']);
  expect(store.read().proposals[0]?.state).toBe('rolled_back');
});

it.each([
  { apiOnly: true as const, brand: 'feishu' as const, journal: 'applying' as const, retry: false },
  { apiOnly: false as const, brand: 'lark' as const, journal: 'rolling_back' as const, retry: true },
])('settles an interrupted $journal on ineligible startup ($brand, apiOnly=$apiOnly) without network', async ({ apiOnly, brand, journal, retry }) => {
  const p = seedProposal();
  const path = teamRolePaths(appId, dataDir).role;
  const before = { bytes: readFileSync(path).toString('base64'), mode: statSync(path).mode & 0o777 };
  const content = 'Revised role';
  writeFileSync(path, content);
  // Write a legacy journal with a real partial write already on disk.
  writeFileSync(store.path, JSON.stringify({ configEpoch: 1, daily: {}, manual: [], proposals: [{
    ...p, state: journal, snapshots: [{ file: { kind: 'role' }, before,
      after: { ...before, bytes: Buffer.from(content).toString('base64') }, expectedNewSha256: sha256(content) }],
  }] }));
  const bot = registerBot({ larkAppId: appId, larkAppSecret: 'fixture', apiOnly, brand, cliId: 'codex',
    allowedUsers: [owner], defaultOncall: { enabled: true, since: 0 }, oncallSelfImprovement: {
      enabled: true, time: '01:00', timezone: 'UTC', analyzer: { kind: 'isolated-cli' }, teamRole: true, skillPaths: [],
    },
  } as BotConfig);
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network'));
  const send = bot.client && vi.spyOn(bot.client.im.message, 'create').mockRejectedValue(new Error('unexpected DM'));
  let controller: ReturnType<typeof startOncallImprovement> | undefined;
  vi.useFakeTimers();
  try {
    const journalBackup = join(dataDir, 'saved-journal');
    if (retry) {
      renameSync(store.path, journalBackup);
      mkdirSync(store.path); // Inject a transient store read failure on the first startup attempt.
    }
    controller = startOncallImprovement(appId, dataDir);
    if (retry) {
      expect(readFileSync(path, 'utf8')).toBe(content);
      rmSync(store.path, { recursive: true });
      renameSync(journalBackup, store.path);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(store.readProposal(p.id)?.state).toBe('rolled_back');
    expect(readTeamRoleStrict(appId, dataDir).role).toBe('Original role');
    expect(getOncallImprovementRuntime(appId)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(store.read().run).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    if (send) expect(send).not.toHaveBeenCalled();
  } finally { controller?.stop(); vi.useRealTimers(); fetch.mockRestore(); send?.mockRestore(); }
});

it('migrates and bounds 120 large legacy proposals while retaining reverse-CAS and hiding expired snapshots', () => {
  const path = skills[0]!;
  const before = 'a'.repeat(64 * 1024);
  const after = 'b'.repeat(64 * 1024);
  const mode = statSync(path).mode & 0o777;
  writeFileSync(path, after);
  const now = Date.now();
  const proposal = seedProposal();
  const edit: ImprovementProposal['edits'][number] = { targetId: 'skill-fixture', content: after, diff: `-${before}\n+${after}`,
    rationale: 'Capture context.', evidenceIds: [], target: { kind: 'skill', path, oldSha256: sha256(before) } };
  const snapshots: ImprovementProposal['snapshots'] = [{
    file: { kind: 'skill', path },
    before: { bytes: Buffer.from(before).toString('base64'), mode }, after: { bytes: Buffer.from(after).toString('base64'), mode },
    expectedNewSha256: sha256(after),
  }];
  const proposals = Array.from({ length: 120 }, (_, i): ImprovementProposal => ({
    ...proposal, id: `fixture-${i}`, createdAt: now - (120 - i) * 1000, state: 'applied', edits: [edit], snapshots,
  }));
  const manual = Array.from({ length: 400 }, (_, i) => ({ key: `manual-${i}`, id: `run-${i}` }));
  const daily = Object.fromEntries(Array.from({ length: 120 }, (_, i) =>
    [new Date(now - i * 86_400_000).toISOString().slice(0, 10), `daily-${i}`]));
  writeFileSync(store.path, JSON.stringify({ configEpoch: 1, daily, manual, proposals }));
  expect(statSync(store.path).size).toBeGreaterThan(40 * 1024 * 1024);
  const current = store.read();
  expect(statSync(store.path).size).toBeLessThan(128 * 1024);
  expect(current.proposals.length).toBeLessThan(proposals.length);
  expect(current.daily[new Date(now).toISOString().slice(0, 10)]).toBe('daily-0');
  expect(Object.keys(current.daily).length).toBeLessThan(120);
  expect(store.manualRun('manual-0')).toBeUndefined();
  expect(store.manualRun('manual-399')).toBe('run-399');

  const details = join(dirname(store.path), sha256(appId));
  const fileStats = () => readdirSync(details).sort().map(name => {
    const { ino, mtimeMs, size } = statSync(join(details, name));
    return { name, ino, mtimeMs, size };
  });
  const files = fileStats();
  expect(files).toHaveLength(current.proposals.length);
  const started = performance.now();
  for (let i = 0; i < 16; i++) store.syncAuthority(`authority-${i}`, '', now);
  expect(performance.now() - started).toBeLessThan(2000);
  expect(fileStats()).toEqual(files);

  const bot = { larkAppId: appId } as BotConfig;
  const noNetwork = async (): Promise<never> => { throw new Error('unexpected network'); };
  const runtime = createOncallImprovementRuntime(appId, dataDir, {
    bot: () => bot, owner: () => owner, groups: () => [], sessions: () => [], now: () => now,
    credential: noNetwork, collect: noNetwork, analyzer: () => ({ analyze: noNetwork }), notify: noNetwork,
  });
  try {
    const listed = [];
    let cursor: string | undefined;
    do {
      const page = runtime.status(owner, cursor);
      listed.push(...page.proposals);
      cursor = page.nextCursor;
    } while (cursor);
    expect(listed.map(p => p.id).reverse()).toEqual(current.proposals.map(p => p.id));
    expect(listed.every(p => p.hasSnapshot)).toBe(true);
    const expired = runtime.status(owner, proposals[0]!.id);
    expect(expired.cursorExpired).toBe(true);
    expect(expired.proposals.map(p => p.id)).toEqual(listed.slice(0, expired.proposals.length).map(p => p.id));
    expect(runtime.rollback(proposals[0]!.id, owner, proposal.version)).toBe(false);
    expect(runtime.rollback(proposals.at(-1)!.id, owner, proposal.version)).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(store.readProposal(proposals.at(-1)!.id)?.state).toBe('rolled_back');
  } finally { runtime.stop(); }
});

it('refuses to enable an individually unencodable Skill before persisting the configuration', async () => {
  const workingDir = join(dataDir, 'repo');
  const path = skills[0]!;
  const header = '---\nname: fixture\ndescription: Sample Skill\n---\n';
  // Its on-disk size is legal, but each control byte takes six bytes in JSON.
  writeFileSync(path, header + '\u0001'.repeat(64 * 1024 - Buffer.byteLength(header)));
  expect(improvementSkillCandidates(workingDir).some(skill => skill.path === path)).toBe(true);
  const bot = registerBot({ larkAppId: appId, larkAppSecret: 'fixture', brand: 'feishu', cliId: 'codex',
    allowedUsers: [owner], defaultOncall: { enabled: true, workingDir, since: 0 },
  } as BotConfig);
  await expect(saveOncallImprovementConfig(appId, owner, {
    enabled: true, time: '01:00', timezone: 'UTC', teamRole: false, skillPaths: [path],
  })).rejects.toThrow('analyzer_input_too_large');
  expect(bot.config.oncallSelfImprovement).toBeUndefined();
});

function roleProposal(id: string, createdAt: number, state: ImprovementProposal['state'], nextRole: string): ImprovementProposal {
  return {
    id,
    version: `ver-${id}`,
    nonce: `nonce-${id}`,
    epoch: 0,
    owner,
    createdAt,
    state,
    coverage: { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false },
    evidence: [],
    notification: { state: 'pending' },
    edits: [{
      targetId: 'team-role',
      content: nextRole,
      rationale: 'Context',
      diff: '',
      evidenceIds: [],
      target: { kind: 'role', oldRole: 'Original role', oldMode: 'every', newMode: 'every' },
    }],
  };
}

for (const peerCount of [59, 60] as const) {
  it(`retains the rollback snapshot when the oldest approved proposal completes apply alongside ${peerCount} newer terminal peers`, () => {
    const fixedNow = 1_760_000_000_000;
    const localStore = new ImprovementStore(dataDir, appId, () => fixedNow);
    const oldest = roleProposal(`old-approved-${peerCount}`, fixedNow, 'approved', 'Revised role');
    localStore.transaction(state => {
      localStore.addProposal(state, oldest);
      for (let i = 0; i < peerCount; i++) {
        localStore.addProposal(state, roleProposal(`peer-rejected-${peerCount}-${i}`, fixedNow + i + 1, 'rejected', `Peer ${i}`));
      }
      return { value: undefined };
    });

    const opts = { appId, dataDir, store: localStore, current: () => true, allowedSkills: () => new Set(skills) };
    applyImprovement(opts, oldest.id);
    expect(readTeamRoleStrict(appId, dataDir).role).toBe('Revised role');

    const applied = localStore.readProposal(oldest.id);
    expect(applied?.state).toBe('applied');
    expect(applied?.snapshots?.length).toBeGreaterThan(0);
    if (peerCount === 60) {
      expect(localStore.readProposal('peer-rejected-60-0')).toBeUndefined();
      expect(localStore.readProposal('peer-rejected-60-1')?.state).toBe('rejected');
    } else {
      expect(localStore.readProposal('peer-rejected-59-0')?.state).toBe('rejected');
    }

    expect(rollbackImprovement(opts, oldest.id, owner, oldest.version)).toBe(true);
    expect(readTeamRoleStrict(appId, dataDir).role).toBe('Original role');
    expect(localStore.readProposal(oldest.id)?.state).toBe('rolled_back');
  });
}

it('orders terminal pruning by terminal transition sequence across auto-supersede, crash recovery, and manual rollback', () => {
  const fixedNow = 1_760_000_000_000;
  const localStore = new ImprovementStore(dataDir, appId, () => fixedNow);

  // 1. Auto-supersede via authority change on an oldest pending proposal alongside 60 newer rejected peers.
  const oldPending = roleProposal('old-pending-supersede', fixedNow, 'pending', 'Pending role');
  localStore.transaction(state => {
    localStore.addProposal(state, oldPending);
    for (let i = 0; i < 60; i++) {
      localStore.addProposal(state, roleProposal(`peer-sup-${i}`, fixedNow + i + 1, 'rejected', `Rejected ${i}`));
    }
    return { value: undefined };
  });
  localStore.syncAuthority('new-authority', '18:00 UTC', fixedNow + 1000);
  expect(localStore.readProposal(oldPending.id)?.state).toBe('superseded');
  expect(localStore.readProposal('peer-sup-0')).toBeUndefined();

  // 2. Crash recovery completion on an oldest applying proposal alongside 60 newer rejected peers.
  const recoverAppId = `${appId}-recover`;
  const storeRecover = new ImprovementStore(dataDir, recoverAppId, () => fixedNow);
  updateTeamRole(recoverAppId, { role: 'Original role', injectMode: 'every' }, undefined, dataDir);
  const oldApplying = roleProposal('old-applying-recover', fixedNow, 'approved', 'Half-written role');
  storeRecover.transaction(state => {
    storeRecover.addProposal(state, oldApplying);
    for (let i = 0; i < 60; i++) {
      storeRecover.addProposal(state, roleProposal(`peer-rec-${i}`, fixedNow + i + 1, 'rejected', `RecPeer ${i}`));
    }
    return { value: undefined };
  });
  applyImprovement({
    appId: recoverAppId,
    dataDir,
    store: storeRecover,
    current: () => true,
    allowedSkills: () => new Set(skills),
    afterWrite: () => { throw new Error('simulated crash'); },
  }, oldApplying.id);
  expect(readTeamRoleStrict(recoverAppId, dataDir).role).toBe('Original role');
  expect(storeRecover.readProposal(oldApplying.id)?.state).toBe('rolled_back');
  expect(storeRecover.readProposal('peer-rec-0')).toBeUndefined();

  // 3. Manual rollback completion on an older applied proposal alongside 59 newer peers + 1 extra terminal peer.
  const rollbackAppId = `${appId}-rollback`;
  const storeRollback = new ImprovementStore(dataDir, rollbackAppId, () => fixedNow);
  updateTeamRole(rollbackAppId, { role: 'Original role', injectMode: 'every' }, undefined, dataDir);
  const oldApplied = roleProposal('old-applied-manual-rollback', fixedNow, 'approved', 'Applied role');
  storeRollback.transaction(state => {
    storeRollback.addProposal(state, oldApplied);
    return { value: undefined };
  });
  const rbOpts = { appId: rollbackAppId, dataDir, store: storeRollback, current: () => true, allowedSkills: () => new Set(skills) };
  applyImprovement(rbOpts, oldApplied.id);
  expect(readTeamRoleStrict(rollbackAppId, dataDir).role).toBe('Applied role');
  storeRollback.transaction(state => {
    for (let i = 0; i < 59; i++) {
      storeRollback.addProposal(state, roleProposal(`peer-rb-${i}`, fixedNow + i + 1, 'rejected', `RbPeer ${i}`));
    }
    return { value: undefined };
  });
  expect(rollbackImprovement(rbOpts, oldApplied.id, owner, oldApplied.version)).toBe(true);
  expect(readTeamRoleStrict(rollbackAppId, dataDir).role).toBe('Original role');
  expect(storeRollback.readProposal(oldApplied.id)?.state).toBe('rolled_back');
  // Adding one more terminal peer must evict peer-rb-0 (oldest remaining terminal), NOT oldApplied (just rolled back).
  storeRollback.transaction(state => {
    storeRollback.addProposal(state, roleProposal('peer-rb-extra', fixedNow + 500, 'rejected', 'Extra peer'));
    return { value: undefined };
  });
  expect(storeRollback.readProposal(oldApplied.id)?.state).toBe('rolled_back');
  expect(storeRollback.readProposal('peer-rb-0')).toBeUndefined();
});

it('keeps an approved proposal retryable when a real target file lock times out, then applies cleanly after release', () => {
  const p = seedProposal();
  withFileLockSync(skills[0]!, () => {
    applyImprovement(options(), p.id);
  });
  const afterBusy = store.read().proposals.find(item => item.id === p.id);
  expect(afterBusy?.state).toBe('approved');
  expect(afterBusy?.error).toBeUndefined();
  expect(readTeamRoleStrict(appId, dataDir)).toEqual({ role: 'Original role', injectMode: 'every' });
  expect(skills.map(path => readFileSync(path, 'utf8'))).toEqual(['Original skill', 'Original skill']);

  // Once the competing lock clears, the next tick applies the proposal cleanly.
  applyImprovement(options(), p.id);
  expect(store.read().proposals.find(item => item.id === p.id)?.state).toBe('applied');
  expect(readTeamRoleStrict(appId, dataDir)).toEqual({ role: 'Revised role', injectMode: 'once' });
  expect(skills.map(path => readFileSync(path, 'utf8'))).toEqual(['Revised skill', 'Revised skill']);
}, 15_000);

it('tolerates transient store FileLockTimeoutError in applyImprovement catch paths without false conflict or unhandled throw', () => {
  const p = seedProposal();
  const lockErr = new FileLockTimeoutError(`${store.path}.lock`, process.pid, 5_000);

  // 1. Store lock times out before entering applying, and catch's own store.read() also hits FileLockTimeoutError.
  const origRead = store.read.bind(store);
  const txSpy = vi.spyOn(store, 'transaction').mockImplementationOnce(() => { throw lockErr; });
  const readSpy = vi.spyOn(store, 'read');
  let readCalls = 0;
  readSpy.mockImplementation(() => {
    readCalls++;
    // First read() happens inside readProposal() at entry; second read() happens inside catch.
    if (readCalls === 2) throw lockErr;
    return origRead();
  });
  try {
    expect(() => applyImprovement(options(), p.id)).not.toThrow();
  } finally {
    txSpy.mockRestore();
    readSpy.mockRestore();
  }
  expect(store.read().proposals.find(item => item.id === p.id)?.state).toBe('approved');
  expect(readTeamRoleStrict(appId, dataDir).role).toBe('Original role');

  // 2. Store lock times out during the second transaction (after entering applying and writing files):
  //    catch must hand off to recoverImprovement and roll back the written files.
  const origTx = store.transaction.bind(store);
  let txCalls = 0;
  const secondTxSpy = vi.spyOn(store, 'transaction').mockImplementation(fn => {
    txCalls++;
    if (txCalls === 2) throw lockErr;
    return origTx(fn);
  });
  try {
    expect(() => applyImprovement(options(), p.id)).not.toThrow();
  } finally {
    secondTxSpy.mockRestore();
  }
  expect(store.read().proposals.find(item => item.id === p.id)?.state).toBe('rolled_back');
  expect(readTeamRoleStrict(appId, dataDir)).toEqual({ role: 'Original role', injectMode: 'every' });
  expect(skills.map(path => readFileSync(path, 'utf8'))).toEqual(['Original skill', 'Original skill']);

  // 3. Genuine target change while approved still settles to conflict (not kept approved).
  const p2 = roleProposal('genuine-conflict', Date.now() + 1, 'approved', 'Changed role');
  store.transaction(state => {
    state.configEpoch = 0;
    store.addProposal(state, p2);
    return { value: undefined };
  });
  updateTeamRole(appId, { role: 'Human modified role', injectMode: 'every' }, undefined, dataDir);
  applyImprovement(options(), p2.id);
  const settled = store.read().proposals.find(item => item.id === p2.id);
  expect(settled?.state).toBe('conflict');
  expect(settled?.error).toBe('target_changed_or_unavailable');
});

it('converges missing-snapshot and missing-detail applying/rolling_back proposals to conflict instead of deadlocking', () => {
  const detailsDir = join(dirname(store.path), sha256(appId));

  // Case 1: rolling_back with hasSnapshot=false (no snapshots recorded in detail).
  const rbNoSnap = roleProposal('rb-no-snap', Date.now(), 'rolling_back', 'Revised role');
  // Case 2: rolling_back with empty snapshots array in detail.
  const rbEmptySnap: ImprovementProposal = {
    ...roleProposal('rb-empty-snap', Date.now() + 1, 'rolling_back', 'Revised role'),
    snapshots: [],
  };
  // Case 3: rolling_back whose detail file is missing on disk.
  const rbMissingDetail = roleProposal('rb-missing-detail', Date.now() + 2, 'rolling_back', 'Revised role');
  // Case 4: non-wiki applying whose detail file is missing on disk.
  const applyingMissingDetail = roleProposal('applying-missing-detail', Date.now() + 3, 'applying', 'Revised role');
  // Case 5: wiki-only applying whose detail file is missing on disk (must also settle pending wikiInbox).
  const wikiApplyingMissingDetail: ImprovementProposal = {
    ...roleProposal('wiki-applying-missing-detail', Date.now() + 4, 'applying', 'Revised role'),
    edits: [],
    includeWikiNotes: true,
    wikiInbox: { status: 'pending', notes: [] },
    wikiNotes: [{
      entity: 'svc-a', title: 'Lost note', kind: 'fact', body: 'Body', confidence: 'high', evidenceIds: [],
    }],
  };
  // Case 6: wiki-only applying with already-written notes whose detail file is missing on disk (must settle to partial).
  const wikiApplyingMissingDetailPartial: ImprovementProposal = {
    ...roleProposal('wiki-applying-missing-detail-partial', Date.now() + 5, 'applying', 'Revised role'),
    edits: [],
    includeWikiNotes: true,
    wikiInbox: {
      status: 'pending',
      notes: [{ digest: 'd1', filename: '2026-12-27-oncall-improvement-svc-a.md', entity: 'svc-a', title: 'Saved note' }],
    },
    wikiNotes: [{
      entity: 'svc-a', title: 'Saved note', kind: 'fact', body: 'Body', confidence: 'high', evidenceIds: [],
    }],
  };

  store.transaction(state => {
    store.addProposal(state, rbNoSnap);
    store.addProposal(state, rbEmptySnap);
    store.addProposal(state, rbMissingDetail);
    store.addProposal(state, applyingMissingDetail);
    store.addProposal(state, wikiApplyingMissingDetail);
    store.addProposal(state, wikiApplyingMissingDetailPartial);
    // Simulate a corrupted index entry claiming hasSnapshot=true while detail snapshots=[].
    state.proposals.find(item => item.id === rbEmptySnap.id)!.hasSnapshot = true;
    return { value: undefined };
  });

  // Delete detail files for cases 3, 4, 5, 6.
  for (const id of [rbMissingDetail.id, applyingMissingDetail.id, wikiApplyingMissingDetail.id, wikiApplyingMissingDetailPartial.id]) {
    rmSync(join(detailsDir, `${sha256(id)}.json`), { force: true });
    expect(store.readProposal(id)).toBeUndefined();
  }

  for (const id of [rbNoSnap.id, rbEmptySnap.id, rbMissingDetail.id, applyingMissingDetail.id, wikiApplyingMissingDetail.id, wikiApplyingMissingDetailPartial.id]) {
    recoverImprovement(options(), id);
  }

  const byId = new Map(store.read().proposals.map(item => [item.id, item] as const));
  expect(byId.get(rbNoSnap.id)?.state).toBe('conflict');
  expect(byId.get(rbNoSnap.id)?.error).toBe('rollback_conflict');
  expect(byId.get(rbEmptySnap.id)?.state).toBe('conflict');
  expect(byId.get(rbEmptySnap.id)?.error).toBe('rollback_conflict');
  expect(byId.get(rbMissingDetail.id)?.state).toBe('conflict');
  expect(byId.get(rbMissingDetail.id)?.error).toBe('rollback_conflict');
  expect(byId.get(applyingMissingDetail.id)?.state).toBe('conflict');
  expect(byId.get(applyingMissingDetail.id)?.error).toBe('interrupted_apply_conflict');
  expect(byId.get(wikiApplyingMissingDetail.id)?.state).toBe('conflict');
  expect(byId.get(wikiApplyingMissingDetail.id)?.error).toBe('interrupted_apply_conflict');
  expect(byId.get(wikiApplyingMissingDetail.id)?.wikiInbox?.status).toBe('failed');
  expect(byId.get(wikiApplyingMissingDetail.id)?.wikiInbox?.error).toBe('interrupted_apply_conflict');
  expect(byId.get(wikiApplyingMissingDetailPartial.id)?.state).toBe('conflict');
  expect(byId.get(wikiApplyingMissingDetailPartial.id)?.error).toBe('interrupted_apply_conflict');
  expect(byId.get(wikiApplyingMissingDetailPartial.id)?.wikiInbox?.status).toBe('partial');
  expect(byId.get(wikiApplyingMissingDetailPartial.id)?.wikiInbox?.error).toBe('interrupted_apply_conflict');
  // Re-running recoverImprovement on converged terminal proposals is a safe no-op.
  recoverImprovement(options(), rbNoSnap.id);
  expect(store.read().proposals.find(item => item.id === rbNoSnap.id)?.state).toBe('conflict');
});

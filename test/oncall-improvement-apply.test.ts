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
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const appId = 'cli_test';
let dataDir: string, skills: string[], store: ImprovementStore;
const options = () => ({ appId, dataDir, store, current: () => true, allowedSkills: () => new Set(skills) });
const owner = 'ou_owner';

function seedProposal(): ImprovementProposal {
  const proposal: ImprovementProposal = { id: 'test', version: 'version', nonce: 'nonce', epoch: 1, owner,
    createdAt: Date.now(), state: 'approved', coverage: { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false },
    evidence: [], notification: { state: 'pending' }, edits: [
      { targetId: 'team-role', content: 'Revised role', rationale: 'Context', diff: '', evidenceIds: [],
        target: { kind: 'role', oldRole: 'Original role', oldMode: 'every', newMode: 'once' } },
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
});

it('applies a complete batch then reverse-CAS preserves post-approval human edits', () => {
  const p = seedProposal();
  const originalMode = statSync(teamRolePaths(appId, dataDir).role).mode & 0o777;
  applyImprovement(options(), p.id);
  expect(readTeamRoleStrict(appId, dataDir)).toEqual({ role: 'Revised role', injectMode: 'once' });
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

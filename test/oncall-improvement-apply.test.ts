import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readTeamRoleStrict, teamRolePaths, updateTeamRole } from '../src/core/role-resolver.js';
import { applyImprovement, improvementSkillCandidates, readImprovementTargets, recoverImprovement, rollbackImprovement } from '../src/services/oncall-improvement/apply.js';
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
  store.transaction(state => { state.configEpoch = 1; state.proposals = [proposal]; return { value: undefined }; });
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
  expect(store.read().proposals[0]?.snapshots?.map(s => s.before?.mode)).toEqual([originalMode, undefined, 0o640, 0o640]);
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
  const [exitCode] = await once(child, 'exit');
  expect(exitCode).toBe(37);
  expect(store.read().proposals[0]?.state).toBe('applying');
  expect(store.read().proposals[0]?.snapshots).toHaveLength(4);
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

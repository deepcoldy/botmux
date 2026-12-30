import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as registry from '../src/bot-registry.js';
import { saveOncallImprovementConfig } from '../src/services/oncall-improvement/runtime.js';
import { withFileLock } from '../src/utils/file-lock.js';

// 行为测试：保存 Oncall 自我改进草稿时，带 playbookSkillName 的配置必须在
// defaultOncall.workingDir 下幂等创建专属 Skill、把真实路径并入 skillPaths 并落盘；
// 重复保存不得覆盖用户对 SKILL.md 的编辑，也不得重复追加路径。
const appId = 'cli_pr4694playbook';
const owner = 'ou_pr4694_owner';
let root = '';
let configPath = '';
let workingDir = '';

afterEach(() => {
  vi.unstubAllEnvs();
  registry.__testOnly_resetBotRegistry();
  if (root) rmSync(root, { recursive: true, force: true });
});

it('creates and binds the named playbook on save and preserves edits across re-saves', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pr4694-playbook-save-')));
  workingDir = join(root, 'workdir');
  mkdirSync(workingDir, { recursive: true });
  configPath = join(root, 'bots.json');
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: appId, larkAppSecret: 'fixture-secret', brand: 'feishu', cliId: 'codex',
    allowedUsers: [owner], defaultOncall: { enabled: true, workingDir, since: 0 },
  }], null, 2), 'utf-8');
  vi.stubEnv('BOTS_CONFIG', configPath);
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));

  const draft = {
    enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
    skillPaths: [], playbookSkillName: 'oncall-playbook',
    analyzer: { kind: 'isolated-cli' },
  };
  await saveOncallImprovementConfig(appId, owner, draft);

  const skillPath = join(workingDir, '.botmux', 'skills', 'oncall-playbook', 'SKILL.md');
  expect(readFileSync(skillPath, 'utf8')).toContain('name: oncall-playbook');

  const persisted = JSON.parse(readFileSync(configPath, 'utf8'))[0];
  expect(persisted.oncallSelfImprovement.playbookSkillName).toBe('oncall-playbook');
  expect(persisted.oncallSelfImprovement.skillPaths).toEqual([skillPath]);
  expect(registry.getBot(appId)?.config.oncallSelfImprovement?.skillPaths).toEqual([skillPath]);

  // 用户/改进流程改过模板后，再次保存同一草稿：文件不被覆盖，路径不重复。
  writeFileSync(skillPath, 'Owner custom notes');
  await saveOncallImprovementConfig(appId, owner, draft);
  expect(readFileSync(skillPath, 'utf8')).toBe('Owner custom notes');
  const rePersisted = JSON.parse(readFileSync(configPath, 'utf8'))[0];
  expect(rePersisted.oncallSelfImprovement.skillPaths).toEqual([skillPath]);
});

it('saves an existing user-level skill without creating a new playbook and rejects arbitrary files', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pr4694-existing-skill-save-')));
  workingDir = join(root, 'workdir');
  const fakeHome = join(root, 'home');
  const userSkillDir = join(fakeHome, '.agents', 'skills', 'vca-meeting-summary-ai');
  const randomDir = join(root, 'random');
  mkdirSync(workingDir, { recursive: true });
  mkdirSync(userSkillDir, { recursive: true });
  mkdirSync(randomDir, { recursive: true });
  const userSkillPath = join(userSkillDir, 'SKILL.md');
  const randomSkillPath = join(randomDir, 'SKILL.md');
  writeFileSync(userSkillPath, '---\nname: vca-meeting-summary-ai\n---\nExisting runbook');
  writeFileSync(randomSkillPath, 'Not in any skill root');

  configPath = join(root, 'bots.json');
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: appId, larkAppSecret: 'fixture-secret', brand: 'feishu', cliId: 'codex',
    allowedUsers: [owner], defaultOncall: { enabled: true, workingDir, since: 0 },
  }], null, 2), 'utf-8');
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('HOME', fakeHome);
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));

  await saveOncallImprovementConfig(appId, owner, {
    enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
    skillPaths: [userSkillPath], analyzer: { kind: 'isolated-cli' },
  });
  const persisted = JSON.parse(readFileSync(configPath, 'utf8'))[0];
  expect(persisted.oncallSelfImprovement.playbookSkillName).toBeUndefined();
  expect(persisted.oncallSelfImprovement.skillPaths).toEqual([userSkillPath]);

  await expect(saveOncallImprovementConfig(appId, owner, {
    enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
    skillPaths: [randomSkillPath], analyzer: { kind: 'isolated-cli' },
  })).rejects.toThrow('skill_not_allowed');
});

it('does not mistake a same-named user skill for the managed playbook when enforcing the 12-path cap', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pr4723-playbook-cap-')));
  workingDir = join(root, 'workdir');
  const fakeHome = join(root, 'home');
  mkdirSync(workingDir, { recursive: true });
  const selected = Array.from({ length: 11 }, (_, i) => {
    const directory = join(fakeHome, '.agents', 'skills', `skill-${i}`);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, 'SKILL.md');
    writeFileSync(path, `Skill ${i}`);
    return path;
  });
  const sameNamedUserSkill = join(fakeHome, '.botmux', 'skills', 'oncall-playbook', 'SKILL.md');
  mkdirSync(join(fakeHome, '.botmux', 'skills', 'oncall-playbook'), { recursive: true });
  writeFileSync(sameNamedUserSkill, 'User-owned skill, not the workspace playbook');
  selected.push(sameNamedUserSkill);

  configPath = join(root, 'bots.json');
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: appId, larkAppSecret: 'fixture-secret', brand: 'feishu', cliId: 'codex',
    allowedUsers: [owner], defaultOncall: { enabled: true, workingDir, since: 0 },
  }], null, 2), 'utf-8');
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('HOME', fakeHome);
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));

  await expect(saveOncallImprovementConfig(appId, owner, {
    enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
    skillPaths: selected, playbookSkillName: 'oncall-playbook', analyzer: { kind: 'isolated-cli' },
  })).rejects.toThrow('invalid_skill_path');
  // Reject before creating a thirteenth path or replacing the saved configuration.
  expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].oncallSelfImprovement).toBeUndefined();

  const eleven = selected.slice(1);
  await saveOncallImprovementConfig(appId, owner, {
    enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
    skillPaths: eleven, playbookSkillName: 'oncall-playbook', analyzer: { kind: 'isolated-cli' },
  });
  const managedPath = join(workingDir, '.botmux', 'skills', 'oncall-playbook', 'SKILL.md');
  const persisted = JSON.parse(readFileSync(configPath, 'utf8'))[0].oncallSelfImprovement;
  expect(persisted.skillPaths).toHaveLength(12);
  expect(persisted.skillPaths).toContain(sameNamedUserSkill);
  expect(persisted.skillPaths).toContain(managedPath);

  // Re-saving the valid full configuration recognizes only the exact managed path.
  await saveOncallImprovementConfig(appId, owner, persisted);
  expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].oncallSelfImprovement.skillPaths).toEqual(persisted.skillPaths);
});

it('revalidates a previously linked adapter-specific user skill after the bot changes CLI', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pr4723-cli-change-skill-')));
  workingDir = join(root, 'workdir');
  const fakeHome = join(root, 'home');
  const cursorSkill = join(fakeHome, '.cursor', 'skills', 'triage', 'SKILL.md');
  mkdirSync(workingDir, { recursive: true });
  mkdirSync(join(fakeHome, '.cursor', 'skills', 'triage'), { recursive: true });
  writeFileSync(cursorSkill, 'Cursor runbook');
  const saved = {
    enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
    skillPaths: [cursorSkill], analyzer: { kind: 'isolated-cli' },
  };
  configPath = join(root, 'bots.json');
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: appId, larkAppSecret: 'fixture-secret', brand: 'feishu', cliId: 'pi',
    allowedUsers: [owner], defaultOncall: { enabled: true, workingDir, since: 0 }, oncallSelfImprovement: saved,
  }], null, 2), 'utf-8');
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('HOME', fakeHome);
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));

  await saveOncallImprovementConfig(appId, owner, saved);
  expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].oncallSelfImprovement.skillPaths).toEqual([cursorSkill]);
});

it.each([false, true])('rejects stale project skills when the working directory changes during the save lock (autoPlaybook=%s)', async autoPlaybook => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pr4723-working-dir-race-')));
  const oldWorkspace = join(root, 'old-workspace');
  const newWorkspace = join(root, 'new-workspace');
  workingDir = oldWorkspace;
  const oldProjectSkill = join(oldWorkspace, '.agents', 'skills', 'old-project', 'SKILL.md');
  mkdirSync(join(oldWorkspace, '.agents', 'skills', 'old-project'), { recursive: true });
  mkdirSync(newWorkspace, { recursive: true });
  writeFileSync(oldProjectSkill, 'Old project skill');
  configPath = join(root, 'bots.json');
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: appId, larkAppSecret: 'fixture-secret', brand: 'feishu', cliId: 'codex',
    allowedUsers: [owner], defaultOncall: { enabled: true, workingDir: oldWorkspace, since: 0 },
  }], null, 2), 'utf-8');
  vi.stubEnv('BOTS_CONFIG', configPath);
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));

  let pending!: Promise<unknown>;
  await withFileLock(configPath, async () => {
    pending = saveOncallImprovementConfig(appId, owner, {
      enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
      skillPaths: [oldProjectSkill], analyzer: { kind: 'isolated-cli' },
      ...(autoPlaybook ? { playbookSkillName: 'oncall-playbook' } : {}),
    });
    // The save has scanned the old workspace synchronously. It cannot read
    // the locked entry until this callback publishes the new directory.
    // Its rejection can beat the holder's async cleanup after unlock.
    void pending.catch(() => {}); // Assert the original promise below.
    const latest = JSON.parse(readFileSync(configPath, 'utf8'))[0];
    latest.defaultOncall.workingDir = newWorkspace;
    writeFileSync(configPath, JSON.stringify([latest], null, 2), 'utf-8');
    registry.getBot(appId).config.defaultOncall!.workingDir = newWorkspace;
  });

  await expect(pending).rejects.toThrow('configuration_changed');
  expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].oncallSelfImprovement).toBeUndefined();
});

it.skipIf(process.platform !== 'linux').each(['owner', 'launch'] as const)('checks the locked current Bot CLI configuration after a %s change', async change => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-native-cli-save-')));
  configPath = join(root, 'bots.json');
  const entry = {
    larkAppId: appId, larkAppSecret: 'fixture-secret', brand: 'feishu', cliId: 'codex', allowedUsers: [owner],
    envPolicy: { mode: 'strict' }, codexAuthSync: 'isolated',
    defaultOncall: { enabled: true, workingDir: root },
  };
  writeFileSync(configPath, JSON.stringify([entry]));
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('BOTMUX_SANDBOX', undefined);
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));
  const draft = {
    enabled: true, time: '18:00', timezone: 'UTC', teamRole: true, skillPaths: [],
    analyzer: { kind: 'bot-cli', scope: 'current-bot' },
  };

  await saveOncallImprovementConfig(appId, owner, draft);
  const [persisted] = registry.loadBotConfigs();
  expect(persisted!.oncallSelfImprovement?.analyzer).toEqual(draft.analyzer);

  const latest = change === 'owner' ? { allowedUsers: ['ou_replacement'] } : { wrapperCli: '/fixture/wrapper' };
  const lockedEntry = { ...entry, ...latest, oncallSelfImprovement: { ...draft, enabled: false } };
  let pending!: ReturnType<typeof saveOncallImprovementConfig>;
  await withFileLock(configPath, async () => {
    pending = saveOncallImprovementConfig(appId, owner, draft);
    void pending.catch(() => {}); // Observe through unlock, assert below.
    writeFileSync(configPath, JSON.stringify([lockedEntry]));
  });
  await expect(pending).rejects.toThrow(change === 'owner' ? 'owner_required' : 'isolated_cli_native_required');
  expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual([lockedEntry]);
});


it.skipIf(process.platform !== 'linux')('lets only the owner save a sensitive playbook with the current CLI analyzer', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-own-cli-save-')));
  workingDir = join(root, 'workdir');
  const skillPath = join(workingDir, '.botmux', 'skills', 'oncall-playbook', 'SKILL.md');
  mkdirSync(join(skillPath, '..'), { recursive: true });
  writeFileSync(skillPath, '---\nname: oncall-playbook\n---\nUse --feature-key <KEY>.\nRun --api-key SYNTHETIC_EXISTING_SECRET\n');
  configPath = join(root, 'bots.json');
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: appId, larkAppSecret: 'fixture-secret', brand: 'feishu', cliId: 'codex',
    allowedUsers: [owner], defaultOncall: { enabled: true, workingDir, since: 0 },
    env: { no_proxy: 'localhost' },
  }]));
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('BOTMUX_SANDBOX', undefined);
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));
  const draft = {
    enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
    skillPaths: [skillPath], playbookSkillName: 'oncall-playbook',
    analyzer: { kind: 'bot-cli', scope: 'current-bot' },
  };
  await expect(saveOncallImprovementConfig(appId, 'ou_other', draft)).rejects.toThrow('owner_required');
  await expect(saveOncallImprovementConfig(appId, owner, {
    ...draft, analyzer: { kind: 'openai-compatible', endpoint: 'https://example.test/v1/chat/completions', model: 'fixture' },
  })).rejects.toThrow('sensitive_target_content');
  await saveOncallImprovementConfig(appId, owner, draft);
  expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].oncallSelfImprovement).toMatchObject({
    analyzer: draft.analyzer, skillPaths: [skillPath],
  });
});

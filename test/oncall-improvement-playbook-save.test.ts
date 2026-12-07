import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as registry from '../src/bot-registry.js';
import { saveOncallImprovementConfig } from '../src/services/oncall-improvement/runtime.js';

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

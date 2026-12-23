import { randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { validatePlaybookSkillName } from './policy.js';
export { validatePlaybookSkillName } from './policy.js';

export function defaultPlaybookSkillTemplate(name: string, locale: 'zh' | 'en'): string {
  if (!validatePlaybookSkillName(name)) throw new Error('invalid_playbook_skill_name');
  const sections = locale === 'zh' ? [
    '用于值班响应、故障排查与团队协作。', '核心业务与最新上下文', '常见故障排查套路', '团队约定与注意事项',
  ] : ['Oncall response, troubleshooting and team coordination.', 'Core services and current context', 'Troubleshooting playbooks', 'Team conventions and precautions'];
  return `---\nname: ${name}\ndescription: ${JSON.stringify(sections[0])}\n---\n\n${sections.slice(1).map(title => `## ${title}\n`).join('\n')}`;
}

function optionalStat(path: string) {
  try { return lstatSync(path); } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  }
}

function playbook(workingDir: string, name: string, locale: 'zh' | 'en', create: boolean) {
  const template = defaultPlaybookSkillTemplate(name, locale);
  const requested = workingDir.startsWith('~/') ? join(homedir(), workingDir.slice(2)) : workingDir;
  if (!isAbsolute(requested)) throw new Error('invalid_skill_path');
  const root = realpathSync(requested);
  const segments = ['.botmux', 'skills', name];
  let directory = root;
  for (const segment of segments) {
    directory = join(directory, segment);
    if (create && !optionalStat(directory)) {
      try { mkdirSync(directory, { mode: 0o700 }); } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
      }
    }
    const stat = optionalStat(directory);
    if (stat && (!stat.isDirectory() || realpathSync(directory) !== directory)) throw new Error('invalid_skill_path');
  }
  const path = join(directory, 'SKILL.md');
  const relativePath = [...segments, 'SKILL.md'].join('/');
  function exists(leaf: string) {
    const stat = optionalStat(leaf);
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024)) throw new Error('invalid_skill_path');
    return !!stat;
  }
  if (!create || exists(path)) return { name, path, relativePath, exists: exists(path), created: false, template };
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let fd = openSync(process.platform === 'linux' ? '/' : directory, flags);
  try {
    if (process.platform === 'linux') {
      for (const part of directory.split('/').filter(Boolean)) {
        const next = openSync(`/proc/self/fd/${fd}/${part}`, flags);
        closeSync(fd);
        fd = next;
      }
    }
    if (realpathSync(directory) !== directory) throw new Error('invalid_skill_path');
    const anchor = process.platform === 'linux' ? `/proc/self/fd/${fd}` : directory;
    const leaf = join(anchor, 'SKILL.md');
    if (exists(leaf)) return { name, path, relativePath, exists: true, created: false, template };
    const temporary = join(anchor, `.oncall-${randomUUID()}.tmp`);
    writeFileSync(temporary, template, { flag: 'wx', mode: 0o600 });
    let created = false;
    try {
      try { linkSync(temporary, leaf); created = true; } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
      }
    } finally { unlinkSync(temporary); }
    fsyncSync(fd);
    if (!exists(leaf)) throw new Error('invalid_skill_path');
    return { name, path, relativePath, exists: true, created, template };
  } finally { closeSync(fd); }
}

export function inspectPlaybookSkill(workingDir: string, name: string, locale: 'zh' | 'en') {
  return playbook(workingDir, name, locale, false);
}

export function ensurePlaybookSkill(workingDir: string, name: string, locale: 'zh' | 'en') {
  return playbook(workingDir, name, locale, true);
}

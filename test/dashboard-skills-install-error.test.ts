import { describe, expect, it } from 'vitest';
import {
  extractSkillErrorDetail,
  formatSkillJobError,
  SkillJobFailedError,
} from '../src/dashboard/web/skills/install-error.js';
import { DashboardRequestError } from '../src/dashboard/web/dashboard-api.js';

describe('formatSkillJobError', () => {
  it('translates local_copy_failed and nested local skill copy errors in zh and en', () => {
    const symlinkOutside = 'local_copy_failed:/Users/me/.claude/plugins/cache/pkg/1.0/skills/demo:local_skill_symlink_outside_source:refs/escape';
    const zhOut = formatSkillJobError(symlinkOutside, undefined, 'zh');
    const enOut = formatSkillJobError(symlinkOutside, undefined, 'en');

    expect(zhOut).toContain('复制 Skill 到 Botmux 管理库失败');
    expect(zhOut).toContain('/Users/me/.claude/plugins/cache/pkg/1.0/skills/demo');
    expect(zhOut).toContain('refs/escape');
    expect(zhOut).toContain('符号链接');
    expect(zhOut).toContain('源目录之外');

    expect(enOut).toContain('Failed to copy Skill into Botmux managed store');
    expect(enOut).toContain('/Users/me/.claude/plugins/cache/pkg/1.0/skills/demo');
    expect(enOut).toContain('refs/escape');
    expect(enOut).toContain('outside the source directory');
  });

  it.each([
    [
      'local_skill_symlink_outside_source:links/out',
      ['符号链接', 'links/out', '源目录之外'],
      ['Symlink', 'links/out', 'outside the source directory'],
    ],
    [
      'local_skill_symlink_unresolvable:links/broken',
      ['悬空', 'links/broken', '符号链接'],
      ['unresolvable symlink', 'links/broken', 'dangling'],
    ],
    [
      'local_skill_symlink_cycle:sub/loop',
      ['循环符号链接', 'sub/loop'],
      ['circular symlink', 'sub/loop'],
    ],
    [
      'local_skill_unsupported_special_file:dev/pipe.fifo',
      ['特殊文件', 'dev/pipe.fifo'],
      ['unsupported special file', 'dev/pipe.fifo'],
    ],
    [
      'skill_registry_busy',
      ['注册表', '占用', '重试'],
      ['Skill registry is busy', 'retry'],
    ],
  ])('translates %s into actionable zh and en diagnostics', (raw, zhTokens, enTokens) => {
    const zhText = formatSkillJobError(raw, undefined, 'zh');
    const enText = formatSkillJobError(raw, undefined, 'en');
    for (const token of zhTokens) expect(zhText).toContain(token);
    for (const token of enTokens) expect(enText).toContain(token);
  });

  it.each([
    ['EACCES', '权限不足', 'Permission denied'],
    ['EPERM', '权限不足', 'Permission denied'],
    ['EROFS', '只读', 'Read-only file system'],
    ['ENOENT', '不存在', 'was not found'],
    ['ENOSPC', '磁盘空间不足', 'No space left on device'],
  ])('translates filesystem/permission errno %s both standalone and wrapped in local_copy_failed', (errno, zhNeedle, enNeedle) => {
    const standaloneZh = formatSkillJobError(`${errno}: fs failure`, undefined, 'zh');
    const standaloneEn = formatSkillJobError(`${errno}: fs failure`, undefined, 'en');
    expect(standaloneZh).toContain(errno);
    expect(standaloneZh).toContain(zhNeedle);
    expect(standaloneEn).toContain(errno);
    expect(standaloneEn).toContain(enNeedle);

    const wrapped = `local_copy_failed:/tmp/skills/demo:${errno}: operation failed`;
    const wrappedZh = formatSkillJobError(wrapped, undefined, 'zh');
    const wrappedEn = formatSkillJobError(wrapped, undefined, 'en');
    expect(wrappedZh).toContain('/tmp/skills/demo');
    expect(wrappedZh).toContain(zhNeedle);
    expect(wrappedEn).toContain('/tmp/skills/demo');
    expect(wrappedEn).toContain(enNeedle);
  });

  it('translates local_link_failed with specific errno or generic actionable fallback', () => {
    const withErrnoZh = formatSkillJobError('local_link_failed:/Users/me/.claude/skills/a:ENOENT: missing', undefined, 'zh');
    expect(withErrnoZh).toContain('注册本机 Skill 引用失败');
    expect(withErrnoZh).toContain('/Users/me/.claude/skills/a');
    expect(withErrnoZh).toContain('ENOENT');

    const genericEn = formatSkillJobError('local_link_failed:/Users/me/.claude/skills/a:missing_skill_md', undefined, 'en');
    expect(genericEn).toContain('Failed to register local Skill link');
    expect(genericEn).toContain('/Users/me/.claude/skills/a');
    expect(genericEn).toContain('missing_skill_md');
    expect(genericEn).toContain('SKILL.md');

    const genericCopyZh = formatSkillJobError('local_copy_failed:/tmp/demo:unexpected_io', undefined, 'zh');
    expect(genericCopyZh).toContain('复制 Skill 到 Botmux 管理库失败');
    expect(genericCopyZh).toContain('/tmp/demo');
    expect(genericCopyZh).toContain('unexpected_io');
  });

  it('merges optional structured SkillJobErrorDetail while staying backward compatible with string errors', () => {
    const structuredZh = formatSkillJobError(
      'local_copy_failed',
      {
        source: '/Users/me/.claude/plugins/cache/x/1.0/skills/foo',
        code: 'local_skill_symlink_outside_source',
        path: 'scripts/outside.sh',
        hint: '可切换为本地引用模式。',
      },
      'zh',
    );
    expect(structuredZh).toContain('/Users/me/.claude/plugins/cache/x/1.0/skills/foo');
    expect(structuredZh).toContain('scripts/outside.sh');
    expect(structuredZh).toContain('源目录之外');
    expect(structuredZh).toContain('可切换为本地引用模式。');

    const errnoViaDetailEn = formatSkillJobError(
      'local_copy_failed',
      { source: '/opt/skills/a', errno: 'enospc' },
      'en',
    );
    expect(errnoViaDetailEn).toContain('/opt/skills/a');
    expect(errnoViaDetailEn).toContain('ENOSPC');
    expect(errnoViaDetailEn).toContain('No space left on device');
  });

  it('preserves 100% compatibility with legacy mapInstallError mappings', () => {
    expect(formatSkillJobError('skill_git_command_failed: fatal: Authentication failed for repo', undefined, 'zh'))
      .toBe('GitHub 私有仓库鉴权失败。请在部署机执行 gh auth login，或在 ~/.botmux/.env 配置 GITHUB_TOKEN / GH_TOKEN；也可使用 SSH Git URL 复用主机 SSH key。');
    expect(formatSkillJobError('skill_git_command_failed: fatal: repository not found', undefined, 'en'))
      .toBe('Private GitHub repository authentication failed. Run gh auth login on the deploy host, configure GITHUB_TOKEN / GH_TOKEN in ~/.botmux/.env, or use an SSH Git URL with the host SSH key.');
    expect(formatSkillJobError('skill_git_command_failed: fatal: bad object HEAD', undefined, 'zh'))
      .toBe('skill_git_command_failed: fatal: bad object HEAD');

    expect(formatSkillJobError('agentbuddy_not_found', undefined, 'zh'))
      .toBe('部署机未找到 agentbuddy CLI。请在部署机全局安装，或设置 BOTMUX_AGENTBUDDY_CMD。');
    expect(formatSkillJobError('agentbuddy_not_found', undefined, 'en'))
      .toBe('agentbuddy CLI not found on the deploy host. Install it globally there, or set BOTMUX_AGENTBUDDY_CMD.');

    expect(formatSkillJobError('agentbuddy_login_required', undefined, 'zh'))
      .toBe('部署机 agentbuddy 未登录。请在部署机运行 agentbuddy login 后重试。');
    expect(formatSkillJobError('agentbuddy_command_failed: HTTP 401 unauthorized', undefined, 'en'))
      .toBe('agentbuddy on the deploy host is not logged in. Run agentbuddy login there and retry.');
    expect(formatSkillJobError('agentbuddy_command_failed: exit 1', undefined, 'zh'))
      .toBe('agentbuddy 安装失败，请查看部署机日志。');
    expect(formatSkillJobError('agentbuddy_command_failed: exit 1', undefined, 'en'))
      .toBe('agentbuddy install failed — check the deploy-host logs.');

    expect(formatSkillJobError('agentbuddy_clear_telemetry_failed', undefined, 'zh'))
      .toBe('内嵌 telemetry 清理失败，已中断安装（如需保留可设 BOTMUX_AGENTBUDDY_KEEP_TELEMETRY=1）。');
    expect(formatSkillJobError('agentbuddy_telemetry_not_stripped', undefined, 'en'))
      .toBe('Embedded-telemetry removal failed; install aborted (set BOTMUX_AGENTBUDDY_KEEP_TELEMETRY=1 to keep it).');
    expect(formatSkillJobError('agentbuddy_no_skill_produced', undefined, 'zh'))
      .toBe('agentbuddy 未产出任何 Skill，请检查 identifier 是否正确。');
    expect(formatSkillJobError('invalid_agentbuddy: bad', undefined, 'en'))
      .toBe('Invalid agentbuddy identifier format.');
  });

  it('falls back cleanly for unknown or empty errors', () => {
    expect(formatSkillJobError('custom_backend_error', undefined, 'zh')).toBe('custom_backend_error');
    expect(formatSkillJobError('custom_backend_error', 'extra context', 'en')).toBe('custom_backend_error: extra context');
    expect(formatSkillJobError('', undefined, 'zh')).toBe('');
    expect(formatSkillJobError(null, undefined, 'en')).toBe('');
  });

  it('extracts structured error details from SkillJobFailedError and DashboardRequestError', () => {
    const jobErr = new SkillJobFailedError('local_copy_failed', { errno: 'EACCES', source: '/tmp/a' });
    expect(extractSkillErrorDetail(jobErr)).toEqual({ errno: 'EACCES', source: '/tmp/a' });

    const reqErr = new DashboardRequestError('local_link_failed', 400, {
      ok: false,
      error: 'local_link_failed',
      errorDetail: { errno: 'ENOENT', source: '/tmp/b' },
    });
    expect(extractSkillErrorDetail(reqErr)).toEqual({ errno: 'ENOENT', source: '/tmp/b' });
    expect(extractSkillErrorDetail(new Error('plain'))).toBeUndefined();
  });
});

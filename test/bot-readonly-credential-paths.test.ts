import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateReadOnlyCredentialPath } from '../src/core/read-only-credential-paths.js';

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-readonly-paths-')));
  const home = join(root, 'home');
  const work = join(root, 'work');
  const attachments = join(home, '.botmux', 'sessions', 'session-a', 'attachments');
  for (const dir of [home, work, join(work, 'src'), attachments, join(home, '.ssh'), join(home, '.config', 'gh')]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(work, 'src', 'index.ts'), 'export const ok = true;\n');
  writeFileSync(join(work, '.env'), 'TOKEN=fixture-only\n');
  writeFileSync(join(work, '.envrc'), 'export TOKEN=fixture-only\n');
  writeFileSync(join(home, '.ssh', 'id_rsa'), 'fixture-only\n');
  writeFileSync(join(home, '.botmux', 'bots.json'), '{}\n');
  writeFileSync(join(home, '.config', 'gh', 'hosts.yml'), 'fixture-only\n');
  writeFileSync(join(attachments, 'note.txt'), 'attachment\n');
  writeFileSync(join(attachments, '.env.production'), 'fixture-only\n');
  symlinkSync(join(work, '.env'), join(work, 'innocent-name'));
  symlinkSync(join(home, '.ssh', 'id_rsa'), join(work, 'key-link'));
  symlinkSync(join(home, '.ssh', 'id_rsa'), join(attachments, 'escape'));
  return { root, home, work, attachments };
}

describe('Bot readonly credential path policy', () => {
  it('blocks direct credentials, credential filenames and links to them', () => {
    const f = fixture();
    const options = { homeDir: f.home, cwd: f.work, allowedAttachmentRoots: [f.attachments] };
    const denied = [
      join(f.home, '.botmux', 'bots.json'),
      join(f.home, '.ssh', 'id_rsa'),
      join(f.home, '.config', 'gh', 'hosts.yml'),
      join(f.home, '.claude.json'),
      join(f.home, '.claude-workspace', 'settings.json'),
      join(f.home, '.codex', 'auth.json'),
      join(f.home, '.lark-cli-bots', 'cli_app', 'config.json'),
      join(f.home, '.local', 'share', 'lark-cli', 'appsecret.enc'),
      join(f.home, 'Library', 'Application Support', 'lark-cli', 'appsecret.enc'),
      join(f.home, '.config', 'glab-cli', 'config.yml'),
      join(f.home, '.cargo', 'credentials.toml'),
      join(f.home, '.m2', 'settings.xml'),
      join(f.home, '.local', 'share', 'bytedcli', 'data', 'sso_session.json'),
      join(f.home, '.config', 'bytedcli', 'config.json'),
      join(f.home, '.meegle', 'session.json'),
      join(f.home, '.kimi-code', 'oauth', 'token.json'),
      join(f.home, '.gemini', 'oauth_creds.json'),
      join(f.home, '.config', 'opencode', 'auth.json'),
      join(f.home, '.local', 'share', 'opencode', 'auth.json'),
      join(f.home, '.cursor', 'auth.json'),
      join(f.home, '.qoder', '.auth', 'token.json'),
      join(f.home, '.atomcode', 'auth.json'),
      join(f.home, '.codebuddy', 'auth.json'),
      join(f.home, '.grok', 'auth.json'),
      join(f.home, '.omp', 'agent', 'auth.json'),
      join(f.home, '.pi', 'agent', 'auth.json'),
      join(f.work, '.env'),
      join(f.work, '.envrc'),
      '/proc/self/environ',
      '/proc/self/cmdline',
      '/proc/1/mem',
      '/proc/1/fd/3',
      '/sys/kernel/security/keys',
      join(f.work, '.ENV.production'),
      join(f.work, 'innocent-name'),
      join(f.work, 'key-link'),
      join(f.work, 'cert.pem'),
      join(f.work, 'service', 'credentials.json'),
      join(f.work, '.git', 'config'),
    ];
    for (const path of denied) {
      expect(evaluateReadOnlyCredentialPath(path, options), path).toMatchObject({ allow: false });
    }
  });

  it('allows normal source files and only the controlled attachment subtree', () => {
    const f = fixture();
    const options = { homeDir: f.home, cwd: f.work, allowedAttachmentRoots: [f.attachments] };
    expect(evaluateReadOnlyCredentialPath('src/index.ts', options)).toMatchObject({ allow: true });
    expect(evaluateReadOnlyCredentialPath('src/../src/index.ts', options)).toMatchObject({ allow: true });
    expect(evaluateReadOnlyCredentialPath('src/../.env', options)).toMatchObject({ allow: false });
    expect(evaluateReadOnlyCredentialPath(join(f.attachments, 'note.txt'), options)).toMatchObject({ allow: true });
    expect(evaluateReadOnlyCredentialPath(join(f.attachments, '.env.production'), options)).toMatchObject({ allow: false });
    expect(evaluateReadOnlyCredentialPath(join(f.attachments, 'escape'), options)).toMatchObject({ allow: false });
    expect(evaluateReadOnlyCredentialPath(join(f.home, '.botmux', 'other.json'), options)).toMatchObject({ allow: false });
  });

  it('expands the managed home and fails closed on canonicalization errors', () => {
    const f = fixture();
    expect(evaluateReadOnlyCredentialPath('~/.ssh/id_rsa', { homeDir: f.home, cwd: f.work }))
      .toMatchObject({ allow: false });
    const denied = evaluateReadOnlyCredentialPath('src/index.ts', {
      homeDir: f.home,
      cwd: f.work,
      realpath: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
    });
    expect(denied).toMatchObject({ allow: false });
  });
});

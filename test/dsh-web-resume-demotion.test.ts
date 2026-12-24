import { describe, expect, it, vi } from 'vitest';
import { cliKeepsExactResumeAcrossRestarts, createCliAdapterSync } from '../src/adapters/cli/registry.js';

describe('DSH-family exact resume across tier-2 restart demotion', () => {
  it('exempts both the SDK and Web Gateway ids but not the PTY TUI', () => {
    expect(cliKeepsExactResumeAcrossRestarts('dsh')).toBe(true);
    expect(cliKeepsExactResumeAcrossRestarts('dsh-web')).toBe(true);
    expect(cliKeepsExactResumeAcrossRestarts('dsh-tui')).toBe(false);
    expect(cliKeepsExactResumeAcrossRestarts('codex')).toBe(false);
    expect(cliKeepsExactResumeAcrossRestarts(undefined)).toBe(false);
  });

  it('keeps the exact resume flags for dsh-web buildArgs', () => {
    vi.stubEnv('BOTMUX_DSH_WEB_URL', 'https://dsh.example/');
    vi.stubEnv('BOTMUX_DSH_WEB_TOKEN_FILE', '/tmp/dsh-web-token');
    try {
      const adapter = createCliAdapterSync('dsh-web');
      const args = adapter.buildArgs({
        sessionId: 'botmux-session',
        resume: true,
        resumeSessionId: 'session-original',
      } as any);
      expect(args).toContain('--resume');
      expect(args).toContain('--resume-session-id');
      const idx = args.indexOf('--resume-session-id');
      expect(args[idx + 1]).toBe('session-original');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

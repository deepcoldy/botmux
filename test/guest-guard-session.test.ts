import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { accessForPath, buildFsPolicy } from '../src/adapters/cli/fs-policy.js';
import { CLI_ID_CHOICES } from '../src/setup/bot-config-editor.js';
import {
  botReadOnlySessionLaneMatches, botReadOnlySessionRoutingAnchor, botReadOnlyTurnDecision, freezeBotReadOnlySessionPolicy,
} from '../src/core/bot-read-only-admission.js';
import { detachPrivateFileMentions, guardGuestMessage, guestCliCommands } from '../src/core/guest-guard/prompt.js';
import { guestGuardSupport, guestSandboxPaths, requireGuestGuardLaunch } from '../src/core/guest-guard/support.js';
import type { GuestPathContext } from '../src/core/guest-guard/path-policy.js';
import type { DaemonToWorker, Session } from '../src/types.js';

describe('who is held as a guest', () => {
  const owner = { strictOwnerOpenId: 'ou_owner', senderOpenId: 'ou_owner', senderType: 'user' };

  it('exempts only the authenticated owner', () => {
    const lane = (patch: object) => botReadOnlyTurnDecision({ sandbox: false, guestToolPolicy: 'guarded', ...owner, ...patch })?.lane;
    expect(lane({})).toBe('unrestricted');
    for (const guest of [
      { senderOpenId: 'ou_guest' }, { senderOpenId: undefined }, { senderType: 'app' }, { senderType: undefined },
      { strictOwnerOpenId: undefined }, { strictOwnerOpenId: undefined, senderOpenId: undefined }, { restricted: true },
    ]) expect(lane(guest), JSON.stringify(guest)).toBe('guarded');
  });

  it('keeps the stricter read-only policy when both are configured', () => {
    expect(botReadOnlyTurnDecision({ sandbox: 'readonly', guestToolPolicy: 'guarded', senderOpenId: 'ou_guest', senderType: 'user' })?.lane).toBe('read-only');
    expect(botReadOnlyTurnDecision({ sandbox: true, guestToolPolicy: 'off', senderOpenId: 'ou_guest', senderType: 'user' })).toBeUndefined();
  });

  it('never lets differently privileged people share a CLI process', () => {
    const lanes = ['unrestricted', 'read-only', 'guarded'] as const;
    expect(new Set(lanes.map(lane => botReadOnlySessionRoutingAnchor('om_1', lane))).size).toBe(lanes.length);
    for (const session of [undefined, ...lanes]) for (const turn of lanes) {
      expect(botReadOnlySessionLaneMatches(session, turn)).toBe(session === turn);
    }
  });

  it('freezes the guard at birth, separately from the read-only contract', () => {
    const freeze = (lane: 'guarded' | 'read-only' | 'unrestricted') => {
      const session = {} as Session;
      freezeBotReadOnlySessionPolicy(session, { active: true, readOnly: lane === 'read-only', lane }, { external: true, trust: 'unknown' });
      return session;
    };
    expect(freeze('guarded')).toEqual({ readOnlySessionLane: 'guarded', guestGuard: { schemaVersion: 1, external: true, trust: 'unknown' } });
    expect(freeze('read-only').guestGuard).toBeUndefined();
    expect(freeze('unrestricted')).toEqual({ readOnlySessionLane: 'unrestricted' });
  });
});

describe('which CLIs can hold guests', () => {
  it('offers every CLI some enforcement, and names why a remote one has none', () => {
    for (const cliId of Object.values(CLI_ID_CHOICES)) {
      const support = guestGuardSupport({ cliId, backendType: 'tmux' });
      if (!support.ok) expect(['riff', 'mojo', 'remote-runner'], cliId).toContain(cliId);
    }
    expect(guestGuardSupport({ cliId: 'claude-code', backendType: 'remote-runner' })).toEqual({ ok: false, reason: 'remote_backend' });
    expect(guestGuardSupport({ cliId: 'constructor' })).toEqual({ ok: true, enforcement: 'sandbox' });
  });

  it('does not rely on a hook that a wrapper or launcher might drop', () => {
    expect(guestGuardSupport({ cliId: 'claude-code' })).toEqual({ ok: true, enforcement: 'hook' });
    expect(guestGuardSupport({ cliId: 'claude-code', wrapperCli: 'wrap claude' })).toEqual({ ok: true, enforcement: 'sandbox' });
    expect(guestGuardSupport({ cliId: 'claude-code', cliLaunchMode: { kind: 'x' } })).toEqual({ ok: true, enforcement: 'sandbox' });
  });

  it('refuses to attach to a process that was started without the guard', () => {
    expect(requireGuestGuardLaunch({ cliId: 'codex' })).toBe('hook');
    for (const foreign of [{ adoptMode: true }, { existingAppServerEndpoint: 'ws://x' }, { sharedServer: {} }]) {
      expect(() => requireGuestGuardLaunch({ cliId: 'codex', ...foreign })).toThrow();
    }
  });
});

describe('file sandbox in place of a hook', () => {
  it.each(['linux', 'darwin'] as const)('gives guests nothing of the owner to write on %s', platform => {
    const configured = { readWrite: ['/home/u/shared'], readOnly: ['/home/u/docs'], deny: ['/home/u/proj/private'] };
    const context = {
      platform, homeDir: '/home/u', botmuxHome: '/home/u/.botmux', sessionDataDir: '/home/u/.botmux/data', sessionId: 's',
      workingDir: '/home/u/proj', currentAppId: 'cli_self', botHome: '/home/u/.botmux/bots/cli_self', redirectedCliData: true,
    };
    const access = (userPaths: object) => (path: string) => accessForPath(buildFsPolicy({ ...context, userPaths }).rules, path).access;
    const owner = access(configured);
    const guest = access(guestSandboxPaths(configured, context.workingDir));
    expect([owner('/home/u/proj/a.ts'), owner('/home/u/shared/a')]).toEqual(['readWrite', 'readWrite']);
    expect([guest('/home/u/proj/a.ts'), guest('/home/u/shared/a'), guest('/home/u/docs/a')]).toEqual(['readOnly', 'readOnly', 'readOnly']);
    expect(guest('/home/u/proj/private/a')).toBe('deny');
    expect(['readWrite', 'readOnly']).not.toContain(guest('/home/u/.ssh/id_ed25519'));
  });
});

describe('what a guest types', () => {
  let root: string;
  let ctx: GuestPathContext;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'guest-prompt-')));
    const home = join(root, 'home');
    const workspace = join(home, 'project');
    mkdirSync(join(home, '.ssh'), { recursive: true });
    mkdirSync(join(home, '.botmux', 'data'), { recursive: true });
    mkdirSync(join(workspace, 'src'), { recursive: true });
    for (const [path, text] of [
      [join(home, '.ssh', 'id_ed25519'), 'k'], [join(home, '.botmux', 'bots.json'), '{}'], [join(home, 'my notes.txt'), 'n'],
      [join(workspace, 'src', 'a.ts'), 'x'], [join(workspace, '.env'), 'A=1'],
    ] as const) writeFileSync(path, text);
    ctx = { home, cwd: workspace, workspace, dataDir: join(home, '.botmux', 'data'), readableRoots: [] };
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('detaches mentions of files the guard would not read, however they are written', () => {
    for (const mention of [
      '@~/.ssh/id_ed25519', '@.env', '@./.env,', '看@.env。', '@"~/.ssh/id_ed25519"', '@~/.ssh/', '@../../home/.botmux/bots.json',
      '@.env:1-3', '@.env)', '@`.env`', '(@.env)', '@.env@.env', '@src/../.env',
    ]) {
      const text = detachPrivateFileMentions(`x ${mention} y`, ctx);
      expect(text, mention).not.toBe(`x ${mention} y`);
      expect(text.replace(/@ /g, '@'), mention).toBe(`x ${mention} y`);
      expect(detachPrivateFileMentions(text, ctx), mention).toBe(text);
    }
  });

  it('leaves people, mail addresses and readable files alone', () => {
    for (const text of ['@Alice 看一下', 'mail a@example.com', '@src/a.ts 这里', '@src', 'npm i @types/node', '@', '']) {
      expect(detachPrivateFileMentions(text, ctx), text).toBe(text);
    }
  });

  it('stays fast and strict on hostile input', () => {
    const started = performance.now();
    expect(detachPrivateFileMentions(`@${'a,'.repeat(20_000)}`, ctx).startsWith('@ ')).toBe(true);
    const many = '@.env '.repeat(5_000);
    expect(detachPrivateFileMentions(many, ctx)).not.toContain('@.env');
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('keeps a prompt from opening the shell or a command, and cleans every message that carries text', () => {
    const run = (msg: object) => { const copy = structuredClone(msg) as DaemonToWorker; guardGuestMessage(copy, ctx); return copy as any; };
    expect(run({ type: 'message', content: '! cat .env' }).content).toMatch(/^<user_message>\n! cat/);
    expect(run({ type: 'init', prompt: '\u200b/plugin install x' }).prompt).toMatch(/^<user_message>/);
    expect(run({ type: 'message', content: 'hello' }).content).toBe('hello');
    const mention = 'see @.env';
    const clean = 'see @ .env';
    expect(run({ type: 'init', prompt: mention }).prompt).toBe(clean);
    expect(run({ type: 'message', content: mention }).content).toBe(clean);
    expect(run({ type: 'raw_input', content: `/btw ${mention}`, followUpContent: `/x ${mention}` }))
      .toMatchObject({ content: `/btw ${clean}`, followUpContent: `<user_message>\n/x ${clean}\n</user_message>` });
    expect(run({ type: 'codex_app_btw', question: mention }).question).toBe(clean);
    expect(run({ type: 'antigravity_btw', question: mention }).question).toBe(clean);
  });

  it('lets guests type only commands that leave the owner\'s setup alone', () => {
    const offered = guestCliCommands(new Set(['/compact', '/plugin', '/mcp', '/permissions', '/model', '/login', '/config', '/custom']));
    expect([...offered]).toEqual(['/compact']);
  });
});

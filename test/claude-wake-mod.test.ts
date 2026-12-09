import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_NATIVE_WAKE_MARKER, supportsClaudeNativeWakeMod } from '../src/services/claude-native-wake.js';
import { ensureClaudeWakeMod } from '../src/skills/claude-wake-mod.js';

const text = '<task-notification>\nA fixture finished.\n</task-notification>';
const wakePromptId = 'ba5278d1-aef0-499c-a707-e7fe8899f8c1';
const ordinaryPromptId = 'c57ae40e-bce7-40a0-9548-dabe5b697c14';
const wake = { text, origin: { kind: 'task-notification' } };
const ordinary = { text, origin: { kind: 'composer' } };
const dirs: string[] = [];

type PromptEvent = { text: string; origin: { kind: string }; turnId?: string };
type ModHook = (
  api: {
    env: { set: (key: string, value: string | undefined) => Promise<{ deny?: string }> };
    session: { info: () => Promise<{ promptId: string }> };
  },
  event: PromptEvent,
  next: (event: PromptEvent) => unknown,
) => Promise<unknown>;

async function installModHook(): Promise<ModHook> {
  const pluginDir = mkdtempSync(join(tmpdir(), 'claude-wake-mod-'));
  dirs.push(pluginDir);
  const modDir = ensureClaudeWakeMod(pluginDir);
  if (!modDir) throw new Error('native wake Mod did not install');
  const hooksDir = join(modDir, 'hooks');
  const { modules } = JSON.parse(readFileSync(join(hooksDir, 'hooks.json'), 'utf8')) as { modules: string[] };
  const { register } = await import(pathToFileURL(join(hooksDir, modules[0]!)).href) as {
    register: (on: (name: string, hook: ModHook) => void) => void;
  };
  let submit: ModHook | undefined;
  register((name, hook) => { if (name === 'prompt.submit') submit = hook; });
  if (!submit) throw new Error('native wake Mod did not register a prompt hook');
  return submit;
}

function createEnvironment() {
  const inherited = new Map<string, string>();
  const set = vi.fn(async (key: string, value: string | undefined) => {
    if (value === undefined) inherited.delete(key);
    else inherited.set(key, value);
    return {};
  });
  return { env: { set }, readMarker: () => inherited.get(CLAUDE_NATIVE_WAKE_MARKER) };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Claude native wake Mod', () => {
  it.each([false, true])('scopes the exact marker to the wake callback (downstream rejects: %s)', async (rejects) => {
    const submit = await installModHook();
    const { env, readMarker } = createEnvironment();
    const run = submit({ env, session: { info: async () => ({ promptId: wakePromptId }) } }, wake, event => {
      expect(event).toBe(wake);
      expect(readMarker()).toBe(`${wakePromptId}:${createHash('sha256').update(text).digest('hex')}`);
      if (rejects) throw new Error('another hook refused the prompt');
      return 'submitted';
    });
    if (rejects) await expect(run).rejects.toThrow('another hook refused the prompt');
    else await expect(run).resolves.toBe('submitted');
    expect(readMarker()).toBeUndefined();
  });

  it('drops a delayed wake lookup overtaken by an ordinary submission with identical text', async () => {
    const submit = await installModHook();
    const { env, readMarker } = createEnvironment();
    const infoStarted = deferred<void>();
    const currentInfo = deferred<{ promptId: string }>();
    const wakeNext = vi.fn(() => { expect(readMarker()).toBeUndefined(); });
    const ordinaryNext = vi.fn(() => { expect(readMarker()).toBeUndefined(); });
    const earlyWake = submit({ env, session: { info: () => {
      infoStarted.resolve();
      return currentInfo.promise;
    } } }, wake, wakeNext);
    await infoStarted.promise;

    const laterOrdinary = submit({ env, session: { info: async () => ({ promptId: ordinaryPromptId }) } }, ordinary, ordinaryNext);
    // The session lookup completed with the newer prompt's ID after the wake
    // callback yielded. Neither classic hook may observe a wake marker.
    currentInfo.resolve({ promptId: ordinaryPromptId });
    await Promise.all([earlyWake, laterOrdinary]);

    expect(env.set).not.toHaveBeenCalled();
    expect(wakeNext).toHaveBeenCalledExactlyOnceWith(wake);
    expect(ordinaryNext).toHaveBeenCalledExactlyOnceWith(ordinary);
  });

  it('drops a wake if the native prompt ID changes during the lookup and hash', async () => {
    const submit = await installModHook();
    const { env, readMarker } = createEnvironment();
    const info = vi.fn()
      .mockResolvedValueOnce({ promptId: wakePromptId })
      .mockResolvedValueOnce({ promptId: ordinaryPromptId });
    await submit({ env, session: { info } }, wake, () => { expect(readMarker()).toBeUndefined(); });
    expect(env.set).not.toHaveBeenCalled();
  });
});

describe('supportsClaudeNativeWakeMod', () => {
  it.each([
    '2.1.332',
    '2.1.333',
    '2.1.336',
    '2.1.336 (Claude Code)',
    '2.1.337',
    '2.1.337 (Claude Code)',
  ])('enables the wake Mod on verified release %s', (version) => {
    expect(supportsClaudeNativeWakeMod(version)).toBe(true);
  });

  it.each([
    undefined,
    '',
    '2.1.331',
    '2.1.338',
    '2.2.336',
    '3.1.336',
    'not-a-version',
  ])('rejects unverified or malformed version %s', (version) => {
    expect(supportsClaudeNativeWakeMod(version)).toBe(false);
  });
});

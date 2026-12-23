// Must stay the first import: this file fakes node:fs, so refuse to run outside
// the data-dir fence instead of touching live botmux data (see the helper).
import './helpers/require-fenced-data-dir.js';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsRace = {
  configRootToSwap: undefined as string | undefined,
  swap: undefined as (() => void) | undefined,
  leafSessionId: undefined as string | undefined,
  leafOpens: 0,
};

vi.mock('node:fs', () => {
  const actual = require('node:fs') as typeof import('node:fs');
  const runSwap = () => {
    const swap = fsRace.swap;
    fsRace.swap = undefined;
    swap?.();
  };
  return {
    ...actual,
    openSync(
      path: import('node:fs').PathLike,
      flags: import('node:fs').OpenMode,
      mode?: import('node:fs').Mode,
    ): number {
      if (typeof flags === 'number') {
        // New implementation: this is the anchored open of the config-root
        // component, after every resolver check has completed.
        if (fsRace.swap && (flags & actual.constants.O_DIRECTORY) !== 0 && String(path).endsWith('/qoder')) {
          runSwap();
        }
        if (
          fsRace.leafSessionId
          && (flags & actual.constants.O_DIRECTORY) === 0
          && String(path).endsWith(`/${fsRace.leafSessionId}.jsonl`)
        ) {
          fsRace.leafOpens += 1;
        }
      }
      return actual.openSync(path, flags, mode);
    },
    realpathSync(path: import('node:fs').PathLike, options?: unknown): unknown {
      // Old implementation: its reader canonicalized the config root here.
      // Triggering the same swap at both implementations' exact check→open
      // boundary makes this regression prove the old escape and the new guard.
      if (fsRace.swap && String(path) === fsRace.configRootToSwap) runSwap();
      return actual.realpathSync(path, options as never);
    },
  };
});

import {
  __resetSessionUsageCachesForTest,
  getSessionUsageWithContext,
} from '../src/core/cost-calculator.js';
import {
  qoderProjectSlug,
  readQoderUsageWithMtime,
} from '../src/services/qoder-usage.js';

const roots: string[] = [];
const prevSessionDataDir = process.env.SESSION_DATA_DIR;
const prevQoderConfigDir = process.env.QODER_CONFIG_DIR;

afterEach(() => {
  fsRace.configRootToSwap = undefined;
  fsRace.swap = undefined;
  fsRace.leafSessionId = undefined;
  fsRace.leafOpens = 0;
  __resetSessionUsageCachesForTest();
  if (prevSessionDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevSessionDataDir;
  if (prevQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
  else process.env.QODER_CONFIG_DIR = prevQoderConfigDir;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function writeTranscript(input: {
  configDir: string;
  workDir: string;
  sessionId: string;
  model: string;
  credits: number;
  ratio?: number;
}): string {
  const projectDir = join(input.configDir, 'projects', qoderProjectSlug(input.workDir));
  mkdirSync(projectDir, { recursive: true });
  const transcript = join(projectDir, `${input.sessionId}.jsonl`);
  const lines = [
    { type: 'runtime-config', model: input.model },
    {
      type: 'assistant',
      message: {
        id: `m_${input.model}`,
        model: input.model,
        usage: {
          credits: input.credits,
          billable: true,
          ...(input.ratio !== undefined ? { context_usage_ratio: input.ratio } : {}),
        },
      },
    },
  ];
  writeFileSync(transcript, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  return transcript;
}

describe('Qoder usage writable-tree read race', () => {
  it.skipIf(process.platform !== 'linux')(
    'fails closed when the config root becomes a symlink after resolution',
    () => {
      const root = makeRoot('botmux-qoder-writable-root-race-');
      const workDir = join(root, 'work');
      const dataDir = join(root, '.botmux', 'data');
      const botQoderDir = join(root, '.botmux', 'bots', 'cli_race', 'qoder');
      const hostConfig = join(root, 'host-config');
      const outsideConfig = join(root, 'outside-config');
      const sessionId = 'racer';
      mkdirSync(workDir, { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(hostConfig, { recursive: true });
      writeTranscript({ configDir: botQoderDir, workDir, sessionId, model: 'inside', credits: 0.11, ratio: 0.11 });
      writeTranscript({ configDir: outsideConfig, workDir, sessionId, model: 'outside', credits: 9.99, ratio: 0.99 });
      process.env.SESSION_DATA_DIR = dataDir;
      process.env.QODER_CONFIG_DIR = hostConfig;

      let swaps = 0;
      fsRace.configRootToSwap = botQoderDir;
      fsRace.swap = () => {
        renameSync(botQoderDir, join(root, 'parked-qoder'));
        symlinkSync(outsideConfig, botQoderDir);
        swaps += 1;
      };

      const result = getSessionUsageWithContext({
        cliId: 'qodercli',
        sessionId: 'botmux-race',
        cliSessionId: sessionId,
        cwd: workDir,
        larkAppId: 'cli_race',
        fresh: true,
      });
      expect(swaps).toBe(1);
      expect(result.snapshot).toEqual({ context: null, tokens: null, turnTokens: null });
      expect(result.contextObservation).toBeUndefined();
    },
  );

  it('revalidates trusted-root ancestors before an unchanged stat-cache hit', () => {
    const root = makeRoot('botmux-qoder-cache-root-race-');
    const workDir = join(root, 'work');
    const writableTreeRoot = join(root, '.botmux', 'bots');
    const botQoderDir = join(writableTreeRoot, 'cli_cache_race', 'qoder');
    const outsideConfig = join(root, 'outside-config');
    const sessionId = 'cache-racer';
    mkdirSync(workDir, { recursive: true });
    const transcript = writeTranscript({
      configDir: botQoderDir, workDir, sessionId, model: 'inside', credits: 0.11, ratio: 0.11,
    });
    const outsideProject = join(outsideConfig, 'projects', qoderProjectSlug(workDir));
    mkdirSync(outsideProject, { recursive: true });
    // Same inode means dev/ino/mtime/ctime/size all stay unchanged after the
    // directory swap. Without ancestor revalidation this must take the cache hit.
    linkSync(transcript, join(outsideProject, `${sessionId}.jsonl`));

    const opts = { fresh: true, writableTreeRoot };
    expect(readQoderUsageWithMtime(transcript, opts)?.snapshot.credits).toBe(0.11);
    renameSync(botQoderDir, join(root, 'parked-cache-qoder'));
    symlinkSync(outsideConfig, botQoderDir);
    expect(readQoderUsageWithMtime(transcript, opts)).toBeNull();
  });

  it('takes observation mtime from the descriptor used for the JSONL content', () => {
    const root = makeRoot('botmux-qoder-observation-fd-');
    const workDir = join(root, 'work');
    const configDir = join(root, 'qoder-config');
    const sessionId = 'same-fd';
    mkdirSync(workDir, { recursive: true });
    const transcript = writeTranscript({
      configDir, workDir, sessionId, model: 'fast', credits: 0.25, ratio: 0.42,
    });
    process.env.QODER_CONFIG_DIR = configDir;
    fsRace.leafSessionId = sessionId;

    const result = getSessionUsageWithContext({
      cliId: 'qodercli',
      sessionId: 'botmux-same-fd',
      cliSessionId: sessionId,
      cwd: workDir,
      fresh: true,
    });
    expect(result.snapshot.credits).toBe(0.25);
    expect(result.contextObservation).toEqual({
      measuredAtMs: Math.round(statSync(transcript).mtimeMs),
      compactions: null,
      source: 'qoder-jsonl',
    });
    expect(fsRace.leafOpens).toBe(1);
  });
});

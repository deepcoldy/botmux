import { isAbsolute } from 'node:path';
import { runnerArgv0 } from '../../core/self-spawn.js';
import { isNativeGatewayCoreProcess } from '../../core/runtime-mode.js';
import { dshRunnerFields } from './dsh.js';
import { resolveRunnerPath } from './runner-path.js';
import { runnerIdentityArgs } from './shared-hints.js';
import type { CliAdapter } from './types.js';
import { dshWebUrl } from '../../services/dsh-web-gateway.js';

export function dshWebConfiguration(env: NodeJS.ProcessEnv = process.env): { gateway: URL; tokenFile: string } {
  const tokenFile = env.BOTMUX_DSH_WEB_TOKEN_FILE?.trim();
  if (!tokenFile || !isAbsolute(tokenFile)) throw new Error('BOTMUX_DSH_WEB_TOKEN_FILE must be an absolute path');
  const browser = dshWebUrl(env.BOTMUX_DSH_WEB_URL, 'BOTMUX_DSH_WEB_URL');
  const gateway = env.BOTMUX_DSH_WEB_API_URL
    ? dshWebUrl(env.BOTMUX_DSH_WEB_API_URL, 'BOTMUX_DSH_WEB_API_URL') : browser;
  return { gateway, tokenFile };
}

export function createDshWebAdapter(): CliAdapter {
  return {
    ...dshRunnerFields,
    id: 'dsh-web',
    // The DSH Web Host owns the model catalog; BotMux only pins/verifies an
    // explicit model, so the curated list stays empty to match CLI_MODEL_CHOICES.
    modelChoices: [],
    resolvedBin: process.execPath,
    executesOutsideWorker: true,
    buildArgs({ sessionId, resume, resumeSessionId, workingDir, botName, botOpenId, larkAppId, locale, model, turnTimeoutMs }) {
      const { gateway, tokenFile } = dshWebConfiguration();
      const args = [
        runnerArgv0('dsh-runner', resolveRunnerPath('dsh-runner.js', { testOverrideEnv: 'BOTMUX_TEST_DSH_RUNNER_PATH' })),
        '--session-id', sessionId, '--web-gateway', gateway.href, '--web-token-file', tokenFile,
        ...runnerIdentityArgs(botName, botOpenId, larkAppId),
      ];
      if (resume) args.push('--resume');
      if (resume && resumeSessionId) args.push('--resume-session-id', resumeSessionId);
      if (isNativeGatewayCoreProcess()) args.push('--native-gateway');
      if (workingDir) args.push('--cwd', workingDir);
      if (locale) args.push('--locale', locale);
      if (model) args.push('--model', model);
      if (turnTimeoutMs && turnTimeoutMs > 0) args.push('--turn-timeout-ms', String(turnTimeoutMs));
      return args;
    },
    buildSessionWebUrl({ cliSessionId }) {
      if (!cliSessionId || !/^session-[A-Za-z0-9_-]{1,160}$/.test(cliSessionId)) return null;
      const url = dshWebUrl(process.env.BOTMUX_DSH_WEB_URL, 'BOTMUX_DSH_WEB_URL');
      const entry = new URL('botmux-session', url);
      entry.searchParams.set('botmuxSession', cliSessionId);
      return entry.href;
    },
  };
}

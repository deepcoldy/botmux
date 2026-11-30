import { createOpenCodeLikeAdapter } from './opencode.js';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import {
  mimocodeCachePath,
  mimocodeConfigPath,
  mimocodeDataPath,
  mimocodeDbPath,
  mimocodeStatePath,
} from '../../services/mimocode-paths.js';

export function createMiMoCodeAdapter(pathOverride?: string) {
  return createOpenCodeLikeAdapter(pathOverride, {
    id: 'mimocode',
    defaultBin: 'mimo',
    dataRoot: mimocodeDataPath(),
    authPaths: [
      mimocodeConfigPath(),
      mimocodeDataPath(),
      mimocodeStatePath(),
      mimocodeCachePath(),
    ],
    dbPath: mimocodeDbPath,
    // MiMoCode shares the OpenCode-like session DB / resume target lookup
    // (buildResumeCommand + checkResumeTargetExists against mimocodeDbPath).
    // Without this bit the resume-fresh policy treats a DB-backed resume as a
    // fresh start and projects the wrong receipt/card (#3087, follow-up #3035);
    // opencode / opencode2 / kimi all set the same capability.
    resumeFindsOwnSession: true,
    skillsDir: `${mimocodeConfigPath()}/skills`,
    hookConfigPath: `${mimocodeConfigPath()}/plugin/botmux-ask.js`,
    modelListArgs: ['models'],
    startupArgs: ['--trust'],
    modelChoices: CLI_MODEL_CHOICES['mimocode'],
  });
}

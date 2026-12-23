import type { ExecutionConcurrencyConfig } from '../../src/core/execution-capacity-policy.js';

export const CONFIG_APP = 'local_config_capacity';
export const CONFIG_BAD = { enabled: true, totalPerBot: 'typo' };
export const CONFIG_G1 = {
  lang: 'zh', repoPickerMode: 'all', executionConcurrency: {
    enabled: true, defaultPerInitiator: 1, totalPerBot: 3,
    perInitiator: { ou_special: 2, ou_global_only: 1 }, maxQueuedSessions: 11,
    maxWaitMs: 6000, maxInputsPerSession: 13, maxInputBytes: 8000, exemptScheduledPerCreator: false,
  },
};
export const CONFIG_G2 = {
  lang: 'en', repoPickerMode: 'repos', executionConcurrency: {
    enabled: true, defaultPerInitiator: 2, totalPerBot: 5,
    perInitiator: { ou_special: 4, ou_global_only: 1 }, maxQueuedSessions: 21,
    maxWaitMs: 4000, maxInputsPerSession: 17, maxInputBytes: 9000, exemptScheduledPerCreator: true,
  },
};
export const CONFIG_G4 = {
  lang: 'zh', repoPickerMode: 'all', executionConcurrency: {
    enabled: true, defaultPerInitiator: 4, totalPerBot: 9,
    perInitiator: { ou_special: 8, ou_global_only: 2 }, maxQueuedSessions: 35,
    maxWaitMs: 12000, maxInputsPerSession: 23, maxInputBytes: 10000, exemptScheduledPerCreator: false,
  },
};
export const CONFIG_BOTS: ReadonlyArray<{ id: string; config: ExecutionConcurrencyConfig | undefined;
  enabled: boolean; defaultPerInitiator: number; totalPerBot: number; special: number; spawn: number; token: number }> = [
  { id: 'unset', config: undefined, enabled: true, defaultPerInitiator: 2, totalPerBot: 5, special: 4, spawn: 1, token: 1 },
  { id: 'full-null', config: { enabled: true, defaultPerInitiator: null, totalPerBot: null, perInitiator: { ou_special: null } },
    enabled: true, defaultPerInitiator: Infinity, totalPerBot: Infinity, special: Infinity, spawn: 1, token: 1 },
  { id: 'partial-creator-null', config: { defaultPerInitiator: null }, enabled: true, defaultPerInitiator: Infinity,
    totalPerBot: 5, special: 4, spawn: 1, token: 1 },
  { id: 'partial-total-null', config: { totalPerBot: null }, enabled: true, defaultPerInitiator: 2,
    totalPerBot: Infinity, special: 4, spawn: 1, token: 1 },
  { id: 'disabled', config: { enabled: false }, enabled: false, defaultPerInitiator: 2,
    totalPerBot: 5, special: 4, spawn: 1, token: 0 },
  { id: 'zero', config: { enabled: true, defaultPerInitiator: 0, totalPerBot: 0 }, enabled: true,
    defaultPerInitiator: 0, totalPerBot: 0, special: 4, spawn: 0, token: 0 },
  { id: 'numeric-precedence', config: { defaultPerInitiator: 3, totalPerBot: 7, perInitiator: { ou_special: 6 } },
    enabled: true, defaultPerInitiator: 3, totalPerBot: 7, special: 6, spawn: 1, token: 1 },
  { id: 'string-unlimited', config: { defaultPerInitiator: 'unlimited', totalPerBot: 'unlimited' },
    enabled: true, defaultPerInitiator: Infinity, totalPerBot: Infinity, special: 4, spawn: 1, token: 1 },
];
export function configBotJson(executionConcurrency?: ExecutionConcurrencyConfig): string {
  return JSON.stringify([{ larkAppId: CONFIG_APP, larkAppSecret: '', apiOnly: true, cliId: 'codex',
    ...(executionConcurrency === undefined ? {} : { executionConcurrency }) }]);
}
export function configJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item === Infinity ? 'Infinity' : item);
}

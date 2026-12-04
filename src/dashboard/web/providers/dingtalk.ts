import { LARK_COPY } from './lark.js';
import { SESSION_CAPABILITIES, type ProviderDescriptor, type SessionCapabilitySet } from './types.js';

/** PR3 exposes connection management only, never shared session/profile actions. */
export const dingtalkProvider: ProviderDescriptor = {
  id: 'dingtalk',
  nameKey: 'provider.dingtalk',
  botKey: row => `dingtalk:${String(row.providerBotId ?? '')}`,
  botKeyPrefix: 'dingtalk:',
  session: {
    defaults: Object.fromEntries(SESSION_CAPABILITIES.map(key => [key, false])) as SessionCapabilitySet,
    controlledWrites: true,
  },
  deployment: { groupsNavigation: false, createSession: false },
  profile: {
    supportedSections: [], cardFields: [], cardButtons: [], quietPreset: null,
    ownerReminderStates: 'declared', modelPins: false, codexConfigInfo: false,
    feedbackChatOverrides: false, feedbackExtensions: false,
  },
  profileAccess: () => ({
    rename: false, console: false, avatar: false, description: false,
    agent: false, agentExtended: false, workingDirectory: false,
    workingDirectoryModes: false, worktree: false, autoStart: false,
    backendExtended: false, role: false, sessions: false, security: false,
    cards: false, backend: false, advancedOther: false, runtimeStatus: false,
    lifecycle: false, platformSections: false,
  }),
  // Shared profile sections are all disabled; no shared copy is rendered.
  copy: LARK_COPY,
};

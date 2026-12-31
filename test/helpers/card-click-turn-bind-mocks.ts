import { vi } from 'vitest';

export const mocks = {
  forkWorker: vi.fn(() => true),
  sendWorkerInput: vi.fn(() => true),
  getIdentity: vi.fn(),
  createSession: vi.fn(),
  closeSession: vi.fn(),
  updateSession: vi.fn(),
  isTeamBot: vi.fn(() => false),
  evaluateTalk: vi.fn(() => ({ allowed: true, reason: 'allowedUser' })),
  grantBlocked: vi.fn(() => false),
  guestToolPolicy: undefined as 'guarded' | 'readonly' | undefined,
  secretPaths: [] as string[],
  assistantSpawn: { kind: 'off' } as { kind: 'off' } | { kind: 'unclaimed' } | { kind: 'owner'; openId: string; workDir: string },
  multiUserGroupsOff: false,
  soloGroupAdmission: vi.fn(async (): Promise<{ ok: boolean; reason?: string }> => ({ ok: true })),
};

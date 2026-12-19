import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { adminListFingerprint, writeBotAdminUnions } from '../src/services/bot-admin-unions-store.js';
import { readReportAdmins, reportOwnerStatus } from '../src/services/bytedcli-report-admins.js';
import { setBotOwner } from '../src/services/bot-owner-store.js';

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
it('offers only the selected bot verified administrators and discards a stale snapshot', () => {
  const root = mkdtempSync(join(tmpdir(), 'report-admins-')); roots.push(root);
  const bots = [{ larkAppId: 'cli_a', larkAppSecret: 'fixture', allowedUsers: ['admin@example.test'], cliId: 'codex' },
    { larkAppId: 'cli_b', larkAppSecret: 'fixture', allowedUsers: ['on_other'], cliId: 'codex' }];
  const file = join(root, 'bots.json'); writeFileSync(file, JSON.stringify(bots)); vi.stubEnv('BOTS_CONFIG', file);
  writeBotAdminUnions(root, 'cli_a', { fingerprint: adminListFingerprint(bots[0].allowedUsers), admins: ['on_admin'], exact: true, updatedAt: 1 });
  writeBotAdminUnions(root, 'cli_b', { fingerprint: adminListFingerprint(bots[1].allowedUsers), admins: ['on_other'], exact: true, updatedAt: 1 });
  setBotOwner(root, 'cli_a', { unionId: 'on_admin', name: 'Fixture administrator' });
  expect(readReportAdmins(root, 'cli_a')).toEqual({ complete: true, admins: [{ unionId: 'on_admin', label: 'Fixture administrator' }] });
  expect(reportOwnerStatus(root, 'cli_a', 'on_other')).toBe('invalid');
  bots[0].allowedUsers = ['replacement@example.test']; writeFileSync(file, JSON.stringify(bots));
  expect(readReportAdmins(root, 'cli_a')).toEqual({ complete: false, admins: [] });
  expect(reportOwnerStatus(root, 'cli_a', 'on_admin')).toBe('unverified');
});
it('allows individually verified administrators in an incomplete roster without granting unresolved identities', () => {
  const root = mkdtempSync(join(tmpdir(), 'report-admins-')); roots.push(root);
  const users = ['on_known', 'ou_unresolved'];
  const file = join(root, 'bots.json'); writeFileSync(file, JSON.stringify([{ larkAppId: 'cli_a', larkAppSecret: 'fixture', allowedUsers: users, cliId: 'codex' }])); vi.stubEnv('BOTS_CONFIG', file);
  writeBotAdminUnions(root, 'cli_a', { fingerprint: adminListFingerprint(users), admins: ['on_known'], exact: false, updatedAt: 1 });
  expect(reportOwnerStatus(root, 'cli_a', 'on_known')).toBe('valid');
  expect(reportOwnerStatus(root, 'cli_a', 'on_unknown')).toBe('unverified');
  expect(readReportAdmins(root, 'cli_missing')).toEqual({ complete: true, admins: [] });
});

/**
 * The consent card a bot sends a person, privately, before it uses a login they made
 * through another bot (services/shared-login-consent.ts). Only that person can
 * answer it: the callback checks the operator against the open_id it was sent to.
 *
 * Static imports plus per-case store reset keep this file runnable on both the
 * Vitest and Bun legs (no vi.resetModules / module-registry reload).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

import { handleCardAction } from '../src/im/lark/card-handler.js';
import { sharedLoginConsentCard } from '../src/im/lark/shared-login-consent-card.js';
import { __resetPersonDirectoryForTest, recordPerson } from '../src/services/person-directory.js';
import { clearSharedLoginConsents, sharedLoginConsented, sharedLoginDeclined } from '../src/services/shared-login-consent.js';

const APP = 'cli_appbbbb';
const PERSON_ON_APP = 'ou_alice_on_b';
const PERSON = 'on_alice';
const deps = { activeSessions: new Map(), sessionReply: vi.fn(async () => 'mid'), lastRepoScan: new Map() } as any;

beforeEach(() => {
  __resetPersonDirectoryForTest();
  clearSharedLoginConsents(PERSON);
  recordPerson(APP, PERSON_ON_APP, PERSON);
});

afterEach(() => {
  clearSharedLoginConsents(PERSON);
  __resetPersonDirectoryForTest();
});

function click(cardJson: string, decision: 'allow' | 'deny', operator: string) {
  const button = JSON.parse(cardJson).elements[1].actions.find((b: any) => b.value.decision === decision);
  return { operator: { open_id: operator, union_id: PERSON }, action: { value: button.value } };
}

describe('shared-login consent card', () => {
  it('the person it was sent to allows: the bot may use their login', async () => {
    const sent = sharedLoginConsentCard({ openId: PERSON_ON_APP, provider: 'Meego', locale: 'zh' });
    const result = await handleCardAction(click(sent, 'allow', PERSON_ON_APP), deps, APP);
    expect(JSON.stringify(result)).toContain('已允许');
    expect(sharedLoginConsented(APP, PERSON_ON_APP)).toBe(true);
  });

  it('declining is recorded, so the bot stops asking', async () => {
    const sent = sharedLoginConsentCard({ openId: PERSON_ON_APP, provider: 'Meego', locale: 'zh' });
    expect(JSON.stringify(await handleCardAction(click(sent, 'deny', PERSON_ON_APP), deps, APP))).toContain('已拒绝');
    expect(sharedLoginConsented(APP, PERSON_ON_APP)).toBe(false);
    expect(sharedLoginDeclined(APP, PERSON_ON_APP)).toBe(true);
  });

  it('someone else clicking it is refused', async () => {
    const sent = sharedLoginConsentCard({ openId: PERSON_ON_APP, provider: 'Meego', locale: 'zh' });
    const result = await handleCardAction(click(sent, 'allow', 'ou_someone_else'), deps, APP);
    expect(result?.toast?.type).toBe('error');
    expect(sharedLoginConsented(APP, PERSON_ON_APP)).toBe(false);
  });

  it('an expired card is refused', async () => {
    const sent = sharedLoginConsentCard({
      openId: PERSON_ON_APP, provider: 'Meego', locale: 'zh',
      now: Date.now() - 24 * 60 * 60_000 - 1,
    });
    const result = await handleCardAction(click(sent, 'allow', PERSON_ON_APP), deps, APP);
    expect(result?.toast?.type).toBe('error');
    expect(sharedLoginConsented(APP, PERSON_ON_APP)).toBe(false);
  });
});

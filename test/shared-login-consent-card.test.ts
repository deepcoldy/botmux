/**
 * The consent card a bot sends a person, privately, before it uses a login they made
 * through another bot (services/shared-login-consent.ts). Only that person can
 * answer it: the callback checks the operator against the open_id it was sent to.
 *
 * Static imports plus per-case store reset keep this file runnable on both the
 * Vitest and Bun legs (no vi.resetModules / module-registry reload).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

import { handleCardAction } from '../src/im/lark/card-handler.js';
import { sharedLoginConsentCard, SHARED_LOGIN_CONSENT_CARD_TTL_MS } from '../src/im/lark/shared-login-consent-card.js';
import { __resetPersonDirectoryForTest, recordPerson } from '../src/services/person-directory.js';
import { clearSharedLoginConsents, sharedLoginConsented, sharedLoginDeclined } from '../src/services/shared-login-consent.js';
import { recallProvenIdentityContent, sessionIdentityDataDir, writeSessionIdentity } from '../src/core/cli-identity.js';
import { config } from '../src/config.js';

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

  it('deny after allow revokes consent and fences already-published Meego identities only', async () => {
    writeSessionIdentity(config.session.dataDir, 'sess-card-proven', {
      tool: 'bytedcli', cloudJwt: 'keep-cloud-jwt', openId: PERSON_ON_APP, meegoHome: '/tmp/shared-meego', turnId: 'turn-card',
    }, 'proven');
    writeSessionIdentity(config.session.dataDir, 'sess-card-single', {
      tool: 'bytedcli', cloudJwt: 'keep-cloud-jwt', openId: PERSON_ON_APP, meegoHome: '/tmp/shared-meego', turnId: 'turn-card',
    }, 'single');
    const allow = sharedLoginConsentCard({ openId: PERSON_ON_APP, provider: 'Meego', locale: 'zh' });
    await handleCardAction(click(allow, 'allow', PERSON_ON_APP), deps, APP);
    expect(sharedLoginConsented(APP, PERSON_ON_APP)).toBe(true);

    const deny = sharedLoginConsentCard({ openId: PERSON_ON_APP, provider: 'Meego', locale: 'zh' });
    await handleCardAction(click(deny, 'deny', PERSON_ON_APP), deps, APP);
    expect(sharedLoginConsented(APP, PERSON_ON_APP)).toBe(false);
    expect(sharedLoginDeclined(APP, PERSON_ON_APP)).toBe(true);

    const proven = recallProvenIdentityContent(config.session.dataDir, 'sess-card-proven', 'turn-card', 'bytedcli');
    expect(proven).toContain('keep-cloud-jwt');
    expect(proven).toContain('BOTMUX_MEEGO_CONSENT=required');
    const single = readFileSync(join(sessionIdentityDataDir(config.session.dataDir, 'sess-card-single'), 'bytedcli.env'), 'utf8');
    expect(single).toContain('keep-cloud-jwt');
    expect(single).toContain('BOTMUX_MEEGO_CONSENT=required');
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
      now: Date.now() - SHARED_LOGIN_CONSENT_CARD_TTL_MS - 1,
    });
    const result = await handleCardAction(click(sent, 'allow', PERSON_ON_APP), deps, APP);
    expect(result?.toast?.type).toBe('error');
    expect(sharedLoginConsented(APP, PERSON_ON_APP)).toBe(false);
  });
});

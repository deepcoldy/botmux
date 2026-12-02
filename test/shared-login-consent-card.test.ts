/**
 * The consent card a bot sends before it uses a Meego login the person made
 * through another bot. Only the person it was sent to can answer it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

const APP = 'cli_appbbbb';
const PERSON_ON_APP = 'ou_alice_on_b';
const PERSON = 'on_alice';
const deps = { activeSessions: new Map(), sessionReply: vi.fn(async () => 'mid'), lastRepoScan: new Map() } as any;

let dir: string;
let savedHome: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-consent-card-'));
  savedHome = process.env.HOME;
  process.env.HOME = dir;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

async function load() {
  vi.resetModules();
  const handler = await import('../src/im/lark/card-handler.js');
  const card = await import('../src/im/lark/shared-login-consent-card.js');
  const directory = await import('../src/services/person-directory.js');
  const consent = await import('../src/services/shared-login-consent.js');
  directory.recordPerson(APP, PERSON_ON_APP, PERSON);
  return { handler, card, consent };
}

function click(cardJson: string, decision: 'allow' | 'deny', operator: string) {
  const button = JSON.parse(cardJson).elements[1].actions.find((b: any) => b.value.decision === decision);
  return { operator: { open_id: operator, union_id: PERSON }, action: { value: button.value } };
}

describe('shared-login consent card', () => {
  it('the person it was sent to allows: the bot may use their login', async () => {
    const { handler, card, consent } = await load();
    const sent = card.sharedLoginConsentCard({ openId: PERSON_ON_APP, provider: 'Meego', locale: 'zh' });
    const result = await handler.handleCardAction(click(sent, 'allow', PERSON_ON_APP), deps, APP);
    expect(JSON.stringify(result)).toContain('已允许');
    expect(consent.sharedLoginConsented(APP, PERSON_ON_APP)).toBe(true);
  });

  it('declining is recorded, so the bot stops asking', async () => {
    const { handler, card, consent } = await load();
    const sent = card.sharedLoginConsentCard({ openId: PERSON_ON_APP, provider: 'Meego', locale: 'zh' });
    expect(JSON.stringify(await handler.handleCardAction(click(sent, 'deny', PERSON_ON_APP), deps, APP))).toContain('已拒绝');
    expect(consent.sharedLoginConsented(APP, PERSON_ON_APP)).toBe(false);
    expect(consent.sharedLoginDeclined(APP, PERSON_ON_APP)).toBe(true);
  });

  it('someone else clicking it is refused', async () => {
    const { handler, card, consent } = await load();
    const sent = card.sharedLoginConsentCard({ openId: PERSON_ON_APP, provider: 'Meego', locale: 'zh' });
    const result = await handler.handleCardAction(click(sent, 'allow', 'ou_someone_else'), deps, APP);
    expect(result?.toast?.type).toBe('error');
    expect(consent.sharedLoginConsented(APP, PERSON_ON_APP)).toBe(false);
  });

  it('an expired card is refused', async () => {
    const { handler, card, consent } = await load();
    const sent = card.sharedLoginConsentCard({
      openId: PERSON_ON_APP, provider: 'Meego', locale: 'zh', now: Date.now() - card.SHARED_LOGIN_CONSENT_CARD_TTL_MS - 1,
    });
    const result = await handler.handleCardAction(click(sent, 'allow', PERSON_ON_APP), deps, APP);
    expect(result?.toast?.type).toBe('error');
    expect(consent.sharedLoginConsented(APP, PERSON_ON_APP)).toBe(false);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import { handleCardAction } from '../src/im/lark/card-handler.js';
import { SHARED_LOGIN_CONSENT_ACTION } from '../src/im/lark/shared-login-consent-card.js';
import { meegoAuthorizationContinuation } from '../src/core/meego-authorization-continuation.js';
import { __resetPersonDirectoryForTest } from '../src/services/person-directory.js';
import { clearSharedLoginConsents } from '../src/services/shared-login-consent.js';
import { t } from '../src/i18n/index.js';

const APP = 'cli_consent_app';
const PERSON = 'ou_consent_actor';
const UNION = 'on_consent_actor';

afterEach(() => {
  meegoAuthorizationContinuation.dispose();
  clearSharedLoginConsents(UNION);
  __resetPersonDirectoryForTest();
});

function allow() {
  return handleCardAction({
    operator: { open_id: PERSON, union_id: UNION },
    context: { open_message_id: 'om_consent_card' },
    action: { value: { action: SHARED_LOGIN_CONSENT_ACTION, decision: 'allow', target_open_id: PERSON, issued_at: Date.now() } },
  }, { activeSessions: new Map(), sessionReply: vi.fn(), lastRepoScan: new Map() } as any, APP);
}

describe('allowing a bot to use the shared Meego login', () => {
  it('tells the person the original conversation continues when a turn is waiting for it', async () => {
    const ds = {
      larkAppId: APP,
      session: { sessionId: 'consent-session', status: 'active' },
    } as DaemonSession;
    meegoAuthorizationContinuation.register(ds, { openId: PERSON, turnId: 'om_turn', channel: 'shared-consent-click' });
    const card = JSON.stringify(await allow());
    expect(card).toContain(t('card.shared_login_consent.allowed_continuing', { provider: 'Meego' }, 'zh'));
  });

  it('keeps the retry hint when nothing is waiting', async () => {
    const card = JSON.stringify(await allow());
    expect(card).toContain(t('card.shared_login_consent.allowed', { provider: 'Meego' }, 'zh'));
  });
});

import { getBot, getBotBrand } from '../../bot-registry.js';
import { queryTriggerUserAuthStatus } from '../../services/trigger-user-auth-status.js';
import { credentialDomain, projectToolCredentialHealth, type ModelCredentialHealth } from '../../services/credential-health.js';
import { modelCredentialHealthStore } from '../credential-recovery.js';
import { resolveTraeLoginTarget } from './trae-login.js';
import { t, localeForBot } from '../../i18n/index.js';

export async function authenticationHealthText(appId: string, openId: string): Promise<string> {
  let model: ModelCredentialHealth = { state: 'unknown', revision: 0 };
  try {
    const target = resolveTraeLoginTarget(getBot(appId).config, { credentialHealth: true });
    if (target) model = modelCredentialHealthStore().read(credentialDomain(target.root, target.bin));
  } catch { /* A missing model probe never means credentials were revoked. */ }
  const user = projectToolCredentialHealth(await queryTriggerUserAuthStatus({ appId, openId, brand: getBotBrand(appId) }));
  const loc = localeForBot(appId);
  const label = (state: string) => t('credential_health.state.' + state, undefined, loc);
  const tool = (value: { state: string; basis: string; expiringSoon: boolean }) => (value.state === 'authorized' && value.basis === 'file-present'
    ? t('credential_health.recorded', undefined, loc) : label(value.state))
    + (value.expiringSoon ? ' · ' + t('credential_health.expiring', undefined, loc) : '');
  return t('credential_health.summary', {
    model: model.state === 'authorized' && model.source === 'native-login' ? t('credential_health.login_verified', undefined, loc) : label(model.state), checked: model.checkedAt ? new Date(model.checkedAt).toISOString() : t('credential_health.unchecked', undefined, loc),
    lark: tool(user.tools['lark-cli']), bytedcli: tool(user.tools.bytedcli),
  }, loc);
}

import { createCipheriv } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Disposable credentials in the native CLI's Linux AES-GCM wire format. */
export function machineLarkFixture(root: string, overrides: Record<string, unknown> = {}) {
  const configDir = join(root, 'machine-config');
  const dataDir = join(root, 'machine-data');
  const store = join(dataDir, 'lark-cli');
  mkdirSync(configDir, { recursive: true }); mkdirSync(store, { recursive: true });
  const key = Buffer.alloc(32, 0x37);
  writeFileSync(join(store, 'master.key'), key, { mode: 0o600 });
  const token = {
    appId: 'cli_machine1234', userOpenId: 'ou_machine1234', accessToken: 'machine-access-fixture',
    refreshToken: 'machine-refresh-fixture', expiresAt: Date.now() + 3_600_000,
    refreshExpiresAt: Date.now() + 86_400_000, scope: 'contact:user:search', ...overrides,
  };
  const config = { currentApp: 'machine-profile', apps: [
    { name: 'decoy', appId: 'cli_decoy1234', brand: 'feishu', users: [{ userOpenId: 'ou_decoy1234' }] },
    { name: 'machine-profile', appId: 'cli_machine1234', brand: 'feishu',
      appSecret: { source: 'keychain', id: 'appsecret:cli_machine1234' },
      users: [{ userOpenId: 'ou_machine1234', userName: '机器用户' }] },
  ] };
  const writeConfig = () => writeFileSync(join(configDir, 'config.json'), JSON.stringify(config), { mode: 0o600 });
  const encrypt = (value: string) => {
    const nonce = Buffer.alloc(12, 0x24), cipher = createCipheriv('aes-256-gcm', key, nonce);
    return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]);
  };
  const tokenPath = join(store, 'cli_machine1234_ou_machine1234.enc');
  const writeToken = () => writeFileSync(tokenPath, encrypt(JSON.stringify(token)), { mode: 0o600 });
  writeConfig(); writeToken();
  writeFileSync(join(store, 'appsecret_cli_machine1234.enc'), encrypt('machine-app-secret-fixture'), { mode: 0o600 });
  return { configDir, dataDir, store, config, token, tokenPath, writeConfig, writeToken, encrypt };
}

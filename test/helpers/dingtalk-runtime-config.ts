import { dirname, join } from 'node:path';
import { dingtalkConfigPath } from '../../src/im/dingtalk/config/discovery.js';
import { commitDingtalkConfiguration } from '../../src/im/dingtalk/config/store.js';
import { dingtalkTemp, testDingtalkConfig } from './dingtalk.js';

export async function dingtalkRuntimeFixture() {
  const temp = dingtalkTemp();
  const root = join(temp.directory, 'dingtalk');
  const file = dingtalkConfigPath('client-test', root), botRoot = dirname(file);
  const config = await commitDingtalkConfiguration({
    file, expectedRaw: undefined,
    value: {
      ...testDingtalkConfig(), displayName: 'Test',
      managedCore: { botId: 'local_dingtalk_test', cli: 'codex', backend: 'pty',
        workingDirectory: temp.directory, stateDir: join(botRoot, 'core-data'), port: 19130 },
    },
  });
  return { ...temp, root, file, botRoot, config };
}

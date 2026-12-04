import { runFeishuKbCommand } from '../lib/cli.mjs';

export default {
  async ['feishu-kb'](ctx, api) {
    const pluginCfg = api?.config?.get?.() || {};
    const appId = process.env.BOTMUX_LARK_APP_ID || '';
    const defaultConfig = pluginCfg?.bots?.[appId]?.configPath || pluginCfg?.configPath || '';
    const result = await runFeishuKbCommand(ctx?.args || [], {
      defaultConfigPath: defaultConfig,
      cwd: process.cwd(),
    });
    return typeof result === 'string' ? result : JSON.stringify(result, null, 2);
  },
};

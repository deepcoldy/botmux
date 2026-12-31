import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';

const fakeOrigin = process.env.BOTMUX_TEST_LARK_FAKE_ORIGIN ?? 'https://fake-feishu.test';
const targetPort = process.env.BOTMUX_TEST_LARK_PORT;

if (targetPort) {
  const rewrite = (url: unknown): unknown =>
    typeof url === 'string' && url.startsWith(fakeOrigin)
      ? `http://127.0.0.1:${targetPort}${url.slice(fakeOrigin.length)}`
      : url;
  defaultHttpInstance.interceptors.request.use((cfg: any) => {
    cfg.url = rewrite(cfg.url);
    if (cfg.baseURL) cfg.baseURL = rewrite(cfg.baseURL);
    return cfg;
  });
}

process.argv = [process.execPath, './src/cli.ts', ...process.argv.slice(2)];
await import('../../src/cli.js');

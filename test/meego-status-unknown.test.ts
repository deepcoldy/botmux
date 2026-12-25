import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import * as auth from '../src/services/meego-auth.js';

const savedPath = process.env.PATH;
let dir = '';
afterEach(() => {
  auth.stopAllMeegoPollers();
  process.env.PATH = savedPath;
  rmSync(dir, { recursive: true, force: true });
});

it('点成功且已存上，紧接着查状态时断网：说查不到，不说没存上；网络恢复后直接可用', async () => {
  dir = mkdtempSync(join(tmpdir(), 'meego-unknown-'));
  process.env.PATH = `${dir}:${savedPath}`;
  const down = join(dir, 'down');
  writeFileSync(join(dir, 'bytedcli'), `#!/bin/sh
s="$HOME/.meegle/credentials-bytedcli.enc"
case "$3 $4" in
  "status ")
    if [ ! -s "$s" ]; then a=false; b=unauthenticated; elif [ -e "${down}" ]; then a=false; b=unknown; else a=true; b=authenticated; fi
    printf '{"status":"success","data":{"authenticated":%s,"official_meegle_cli_authenticated":%s,"official_meegle_cli_status":"%s"}}\\n' $a $a $b ;;
  "login --begin") echo '{"status":"success","data":{"verification_uri_complete":"https://m.example/x","complete_token":"t"}}' ;;
  *) echo x > "$s"; : > "${down}"; echo '{"status":"success","data":{"login_status":"success"}}' ;;
esac
`);
  chmodSync(join(dir, 'bytedcli'), 0o755);
  const openId = 'ou_status_unknown';
  await auth.requestMeegoLogin(openId);
  auth.stopAllMeegoPollers();
  expect((await auth.requestMeegoLogin(openId)).state).toBe('unavailable');
  expect(await auth.describeMeegoAuth(openId)).toBe('unavailable');
  rmSync(down);
  expect((await auth.requestMeegoLogin(openId)).state).toBe('ready');
});

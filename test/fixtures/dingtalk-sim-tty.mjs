import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import * as pty from '../../src/utils/pty.js';

assert.equal(process.env.BOTMUX_FENCED_RUN,'1');
const home = realpathSync(process.env.HOME);
const terminal = pty.spawn(process.execPath,[join(home,'app/dist/cli.js'),'setup'],{
  cwd:join(home,'workspace'),env:process.env,cols:200,rows:40,
});
const input = createInterface({input:process.stdin});
input.on('line',line=>terminal.write(line+'\r'));
terminal.onData(chunk=>process.stdout.write(chunk));
const kill = ()=>terminal.kill();
input.on('close',kill);process.once('SIGTERM',kill);
terminal.onExit(event=>{input.removeListener('close',kill);input.close();process.stdin.destroy();process.exitCode=event.exitCode;});

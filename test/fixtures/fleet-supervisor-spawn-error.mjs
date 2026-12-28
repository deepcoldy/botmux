import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const missing = process.env.BOTMUX_TEST_MISSING_SUPERVISOR;
if (!missing) throw new Error('BOTMUX_TEST_MISSING_SUPERVISOR is required');
const originalSpawn = childProcess.spawn;
childProcess.spawn = function spawnWithFailedSupervisor(command, args, options) {
  const list = Array.isArray(args) ? args : [];
  if (list.some(arg => String(arg).includes('index-supervisor.js') || arg === '__supervisor')) {
    return originalSpawn.call(this, missing, list, options);
  }
  return originalSpawn.call(this, command, args, options);
};
syncBuiltinESMExports();

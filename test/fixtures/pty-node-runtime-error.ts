import { spawn } from '../../src/utils/pty.js';

try {
  spawn('/bin/true', [], { env: { PATH: '/usr/bin:/bin' } });
  process.stdout.write(JSON.stringify({ error: '' }));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
}

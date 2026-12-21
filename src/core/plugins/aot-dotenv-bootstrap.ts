// AOT disables implicit dotenv autoload. The plugin supervisor historically
// inherited operator variables from ~/.botmux dotenv files before spawning
// legacy services, so restore exactly that path explicitly. Existing env wins.
// This side-effect import MUST remain first in index-plugin-supervisor.ts.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isAotBinary } from '../self-spawn.js';
import { loadBunCompatibleDotenv } from './dotenv-compat.js';

if (isAotBinary()) loadBunCompatibleDotenv(join(homedir(), '.botmux'));

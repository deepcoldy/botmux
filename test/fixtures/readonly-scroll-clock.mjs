// Worker-only wall clock. The parent pins the file timestamp after startup
// and advances it once all sockets have drained. Timers and test deadlines
// run normally, even when the real tmux writes span several seconds.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread } from 'node:worker_threads';

if (isMainThread && process.send && process.env.SESSION_DATA_DIR) {
  const clock = join(process.env.SESSION_DATA_DIR, 'scroll-clock');
  const now = Date.now;
  Date.now = () => statSync(clock, { throwIfNoEntry: false })?.mtimeMs ?? now();
}

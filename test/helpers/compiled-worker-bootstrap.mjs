// source-worker-bootstrap.ts for a Bun-leg run that already emitted src: same order,
// same ACK, loading the emitted files under plain Node. spawnNodeTsScript picks it.
import { pathToFileURL } from 'node:url';

const worker = pathToFileURL(process.env.BOTMUX_TEST_COMPILED_WORKER);
await import(new URL('./worker-ipc-preload.js', worker).href);
await import(worker.href);
process.send?.({ type: 'worker_ipc_ready' });

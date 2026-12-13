import { createInterface } from 'node:readline';
import {
  MAX_REMOTE_RUNNER_LINE_BYTES, REMOTE_RUNNER_PROTOCOL, REMOTE_RUNNER_PROTOCOL_VERSION,
  type RemoteRunnerCommand,
} from './adapters/backend/remote-runner-protocol.js';
import { readProfile, TMatesClient, TMatesError } from './adapters/tmates/client.js';
import { TMatesProvider } from './adapters/tmates/provider.js';

export async function runTMates(): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let provider: TMatesProvider | undefined;
  try {
    const path = process.env.TMATES_BOT_PROFILE;
    for await (const line of input) {
      if (Buffer.byteLength(line) > MAX_REMOTE_RUNNER_LINE_BYTES) break;
      let command: RemoteRunnerCommand;
      try { command = JSON.parse(line); } catch { break; }
      if (!command || command.protocol !== REMOTE_RUNNER_PROTOCOL || command.version !== REMOTE_RUNNER_PROTOCOL_VERSION ||
          !command.requestId || (!provider && command.type !== 'hello')) break;
      try {
        provider ??= new TMatesProvider(new TMatesClient(() => readProfile(path)),
          event => process.stdout.write(JSON.stringify(event) + '\n'));
      } catch (error) {
        if (!(error instanceof TMatesError)) throw error;
        process.stdout.write(JSON.stringify({ protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION,
          type: 'failure', requestId: command.requestId, code: error.code, message: error.message,
          status: 'failed', retryable: false }) + '\n');
        break;
      }
      await provider.accept(command);
    }
  } finally {
    input.close();
    provider?.dispose();
  }
}

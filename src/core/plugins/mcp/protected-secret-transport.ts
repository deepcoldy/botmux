import { spawn, type ChildProcessWithoutNullStreams, type IOType } from 'node:child_process';
import { PassThrough, type Duplex, type Stream } from 'node:stream';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

export interface ProtectedSecretServerParameters {
  command: string;
  args?: string[];
  env: Record<string, string>;
  cwd?: string;
  stderr?: IOType | Stream | number;
  requestSecretChannel: () => Promise<Duplex>;
}

/** Stdio MCP transport with one daemon-served, per-child channel mapped to fd 3. */
export class ProtectedSecretClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private process?: ChildProcessWithoutNullStreams;
  private started = false;
  private closed = false;
  private closePromise?: Promise<void>;
  private readonly readBuffer = new ReadBuffer();
  private readonly stderrStream: PassThrough | null;

  constructor(private readonly server: ProtectedSecretServerParameters) {
    this.stderrStream = server.stderr === 'pipe' || server.stderr === 'overlapped'
      ? new PassThrough()
      : null;
  }

  async start(): Promise<void> {
    if (this.started) throw new Error('ProtectedSecretClientTransport already started');
    if (this.closed) throw new Error('ProtectedSecretClientTransport closed');
    this.started = true;
    const secretChannel = await this.server.requestSecretChannel();
    if (this.closed) {
      secretChannel.destroy();
      throw new Error('ProtectedSecretClientTransport closed');
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const resolveOnce = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const rejectOnce = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const child = spawn(this.server.command, this.server.args ?? [], {
        env: this.server.env,
        stdio: ['pipe', 'pipe', this.server.stderr ?? 'inherit', secretChannel],
        shell: false,
        windowsHide: true,
        cwd: this.server.cwd,
      });
      this.process = child as ChildProcessWithoutNullStreams;
      child.once('error', error => {
        secretChannel.destroy();
        rejectOnce(error);
        this.onerror?.(error);
      });
      child.once('spawn', () => {
        secretChannel.destroy();
        if (this.closed) {
          void this.close();
          rejectOnce(new Error('ProtectedSecretClientTransport closed'));
          return;
        }
        resolveOnce();
      });
      child.once('close', () => {
        secretChannel.destroy();
        this.process = undefined;
        rejectOnce(new Error('ProtectedSecretClientTransport closed before spawn'));
        this.onclose?.();
      });
      child.stdin?.on('error', error => this.onerror?.(error));
      child.stdout?.on('data', chunk => {
        try {
          this.readBuffer.append(chunk);
          while (true) {
            const message = this.readBuffer.readMessage();
            if (message === null) break;
            this.onmessage?.(message);
          }
        } catch (error) {
          this.onerror?.(error as Error);
          void this.close();
        }
      });
      child.stdout?.on('error', error => this.onerror?.(error));
      if (this.stderrStream && child.stderr) child.stderr.pipe(this.stderrStream);
    });
  }

  get stderr(): Stream | null {
    return this.stderrStream ?? this.process?.stderr ?? null;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.closePromise) {
      await this.closePromise;
      return;
    }
    const child = this.process;
    this.process = undefined;
    if (!child) {
      this.readBuffer.clear();
      return;
    }
    this.closePromise = (async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
        try { child.stdin?.end(); } catch {}
        await Promise.race([closed, new Promise<void>(resolve => setTimeout(resolve, 2_000).unref())]);
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGTERM'); } catch {}
          await Promise.race([closed, new Promise<void>(resolve => setTimeout(resolve, 2_000).unref())]);
        }
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }
      this.readBuffer.clear();
    })();
    await this.closePromise;
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.process?.stdin) {
        reject(new Error('Not connected'));
        return;
      }
      const payload = serializeMessage(message);
      if (this.process.stdin.write(payload)) resolve();
      else this.process.stdin.once('drain', resolve);
    });
  }
}

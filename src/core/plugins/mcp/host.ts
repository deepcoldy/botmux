import { randomBytes } from 'node:crypto';
import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type Server as NetServer, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type {
  GatewayLinkRefRegistrationHandler,
  GatewayTrustedResultDeliveryHandler,
  GatewayTrustedResultStatusHandler,
  GatewayTrustedTurnIdentityProvider,
  GatewayTrustedTurnIdentity,
  GatewayReadOnlyPolicy,
  GatewayOwnerSendSignatureProvider,
  GatewaySubstituteSessionReadCapability,
} from './gateway.js';
import { acceptMcpGatewayHandshake, mcpGatewayAuthTokenPath } from './socket-auth.js';
import { ensurePrivateGatewayDir, sessionMcpGatewaySocketDir } from './socket-dir.js';
import type { ProtectedMcpWorkerPolicy } from '../../protected-mcp-capabilities.js';
import { snapshotResultEgressPolicy, type GatewayResultEgressPolicyInput } from './result-egress-policy.js';
import type { ProtectedMcpCallLifetimeHandler } from './protected-turn-lifetime.js';

export interface SessionMcpGatewayHost {
  socketPath: string;
  socketDir: string;
  close(): Promise<void>;
}

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Seatbelt deny for every Gateway socket directory owned by this OS user. */
export function sessionMcpGatewayPathRegex(
  socketRoot: string,
  uid: number = process.getuid?.() ?? 0,
): string {
  const root = socketRoot.replace(/\/+$/, '');
  return `^${escapeForRegex(root)}/bmcp-${uid}-[^/]+(?:/|$)`;
}

export {
  ensurePrivateGatewayDir,
  pinSessionMcpGatewaySocketRoot,
  sessionMcpGatewaySocketDir,
  sessionMcpGatewaySocketPath,
  sessionMcpGatewaySocketRoot,
  sessionProtectedHttpEgressSocketPath,
} from './socket-dir.js';

/** Rotate the Gateway auth token atomically (tmp + rename) so a relay that
 *  re-reads the file mid-rotation always sees either the old or the new token,
 *  never a partial write or a missing file. */
function rotateGatewayAuthToken(socketPath: string): string {
  const token = randomBytes(32).toString('base64url');
  const finalPath = mcpGatewayAuthTokenPath(socketPath);
  const tmpPath = `${finalPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, `${token}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(tmpPath, finalPath);
  return token;
}

function isExpectedSocketDisconnectError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPIPE' || code === 'ECONNRESET' || code === 'ERR_STREAM_DESTROYED';
}

/**
 * Serve a session's credential-bearing Gateway in the trusted worker process.
 * The CLI receives only a Unix socket capability and never reads the runtime
 * descriptor snapshot or plugin credentials itself.
 */
export async function startSessionMcpGatewayHost(opts: {
  sessionId: string;
  dataDir: string;
  trustedTurnIdentity?: GatewayTrustedTurnIdentityProvider;
  refreshTrustedTurnIdentity?: () => Promise<GatewayTrustedTurnIdentity | undefined>;
  trustedResultDelivery?: GatewayTrustedResultDeliveryHandler;
  trustedResultStatus?: GatewayTrustedResultStatusHandler;
  protectedCallLifetime?: ProtectedMcpCallLifetimeHandler;
  observeScheduledHandoffUnknown?: (identity: GatewayTrustedTurnIdentity | undefined) => void;
  protectedResultDeliveryAvailable?: () => boolean;
  resultEgressPolicy?: GatewayResultEgressPolicyInput;
  linkRefRegistration?: GatewayLinkRefRegistrationHandler;
  requestProtectedSecretChannel?: (capabilityId: string) => Promise<Duplex>;
  protectedMcpPolicy?: ProtectedMcpWorkerPolicy;
  protectedEgressSocketPath?: string;
  ownerSendSignature?: GatewayOwnerSendSignatureProvider;
  readOnly?: GatewayReadOnlyPolicy;
  substituteSessionRead?: GatewaySubstituteSessionReadCapability;
  onError?: (error: Error) => void;
}): Promise<SessionMcpGatewayHost> {
  // Workers also import this module for socket paths. Load the SDK only
  // when a session starts a gateway, before changing socket or token files.
  const [{ StdioServerTransport }, { PluginMcpGateway }] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('./gateway.js'),
  ]);
  const resultEgressPolicy = snapshotResultEgressPolicy(opts.resultEgressPolicy);
  const socketDir = sessionMcpGatewaySocketDir(opts.sessionId, opts.dataDir);
  const socketPath = join(socketDir, 'g.sock');
  ensurePrivateGatewayDir(socketDir);
  // A stale socket file from a dead worker generation blocks bind(); a live
  // predecessor is impossible (the daemon runs one worker per session), so
  // removing it unconditionally is safe and makes the fresh host authoritative.
  rmSync(socketPath, { force: true });
  const authToken = rotateGatewayAuthToken(socketPath);

  const sockets = new Set<Socket>();
  const connectionClosers = new Set<() => Promise<void>>();
  const pendingConnections = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;
  const reportError = (error: unknown): void => {
    opts.onError?.(error instanceof Error ? error : new Error(String(error)));
  };

  const server: NetServer = createServer((socket) => {
    // Attach a persistent error handler immediately on accept so EPIPE/ECONNRESET
    // after handshake cleanup, before StdioServerTransport.start(), or after
    // transport.close() never becomes an uncaught worker crash.
    socket.on('error', (error) => {
      if (!closing && !isExpectedSocketDisconnectError(error)) {
        reportError(error);
      }
      socket.destroy();
    });
    if (closing) {
      socket.destroy();
      return;
    }

    sockets.add(socket);
    socket.setNoDelay(true);

    let gateway: InstanceType<typeof PluginMcpGateway> | undefined;
    let gatewayClose: Promise<void> | undefined;
    let connectionClosed = false;

    const closeGateway = (): Promise<void> => {
      connectionClosed = true;
      if (!gateway) return Promise.resolve();
      gatewayClose ??= gateway.close()
        .catch(reportError)
        .finally(() => connectionClosers.delete(closeConnection));
      return gatewayClose;
    };

    const closeConnection = (): Promise<void> => {
      connectionClosed = true;
      socket.destroy();
      return closeGateway();
    };

    connectionClosers.add(closeConnection);
    socket.once('close', () => {
      sockets.delete(socket);
      void closeGateway().finally(() => {
        if (!gateway) connectionClosers.delete(closeConnection);
      });
    });

    const setup = (async () => {
      if (!await acceptMcpGatewayHandshake(socket, authToken)) return;
      if (closing || connectionClosed || socket.destroyed) {
        socket.destroy();
        return;
      }
      const createdGateway = new PluginMcpGateway(undefined, {
        ...process.env,
        SESSION_DATA_DIR: opts.dataDir,
        BOTMUX_SESSION_ID: opts.sessionId,
      }, {
        trustedTurnIdentity: opts.trustedTurnIdentity,
        refreshTrustedTurnIdentity: opts.refreshTrustedTurnIdentity,
        trustedResultDelivery: opts.trustedResultDelivery,
        trustedResultStatus: opts.trustedResultStatus,
        protectedCallLifetime: opts.protectedCallLifetime,
        observeScheduledHandoffUnknown: opts.observeScheduledHandoffUnknown,
        protectedResultDeliveryAvailable: opts.protectedResultDeliveryAvailable,
        resultEgressPolicy,
        linkRefRegistration: opts.linkRefRegistration,
        requestProtectedSecretChannel: opts.requestProtectedSecretChannel,
        protectedMcpPolicy: opts.protectedMcpPolicy,
        protectedEgressSocketPath: opts.protectedEgressSocketPath,
        ownerSendSignature: opts.ownerSendSignature,
        readOnly: opts.readOnly,
        substituteSessionRead: opts.substituteSessionRead,
      });
      gateway = createdGateway;
      if (closing || connectionClosed || socket.destroyed) {
        socket.destroy();
        await closeGateway();
        return;
      }
      await createdGateway.connect(new StdioServerTransport(socket, socket));
      if (closing || connectionClosed || socket.destroyed) {
        socket.destroy();
        await closeGateway();
        return;
      }
      socket.resume();
    })().catch(async (error) => {
      if (!closing && !connectionClosed) reportError(error);
      socket.destroy();
      await closeGateway();
    }).finally(() => {
      pendingConnections.delete(setup);
      if (socket.destroyed && !gateway) {
        connectionClosers.delete(closeConnection);
      }
    });
    pendingConnections.add(setup);
  });
  await new Promise<void>((resolve, reject) => {
    const onInitialError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onInitialError);
      resolve();
    };
    server.once('error', onInitialError);
    server.once('listening', onListening);
    server.listen(socketPath);
  }).catch((error) => {
    rmSync(socketPath, { force: true });
    throw error;
  });
  server.on('error', reportError);
  try {
    chmodSync(socketPath, 0o600);
  } catch (error) {
    server.close();
    rmSync(socketPath, { force: true });
    throw error;
  }

  return {
    socketPath,
    socketDir,
    close(): Promise<void> {
      closing ??= (async () => {
        for (const socket of sockets) socket.destroy();
        // Revoke the listener capability before the first await. Worker signal
        // handlers call process.exit(), so async-only cleanup would otherwise
        // leave a stale connectable socket behind.
        //
        // Deliberately unlink ONLY the socket file — the directory (and the
        // auth token inside it) must survive worker generations: a sandboxed
        // persistent pane bind-mounts this directory BY INODE (bwrap --ro-bind),
        // so deleting and recreating the directory would permanently detach the
        // pane's view. The replacement host reuses the directory in place,
        // rotates the token, and re-binds the socket at the same path so the
        // pane's relay can reconnect. A token file without a listener grants
        // nothing. The directory itself goes when the session is durably
        // closed (removeSessionMcpGatewayDir, run by the daemon after the
        // worker exits) or when the orphan sweep finds nobody using it.
        rmSync(socketPath, { force: true });
        const serverClosed = new Promise<void>((resolve) => {
          if (!server.listening) {
            resolve();
            return;
          }
          server.close(() => resolve());
        });
        for (const close of [...connectionClosers]) void close();
        await Promise.allSettled([...pendingConnections]);
        await Promise.allSettled([...connectionClosers].map(close => close()));
        await serverClosed;
      })();
      return closing;
    },
  };
}

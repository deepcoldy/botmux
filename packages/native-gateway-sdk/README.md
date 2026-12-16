# @botmux-ai/native-gateway-sdk

Daemon-independent SDK for a native IM gateway that owns one dedicated Botmux core-only process. Node.js 22 or later; no third-party runtime dependencies.

## Exports

- `@botmux-ai/native-gateway-sdk`: all public APIs below.
- `/protocol`: canonical route builders, headers, credential/launch environment names, protocol v1 capabilities, self-contained wire types, and strict launch-descriptor parsing.
- `/client`: the narrow authenticated loopback client.
- `/managed-core`: environment projection, direct launch, authenticated proof hook, lifecycle, and birth-bound generation recovery.

## Protocol and launch descriptor

```ts
import {
  NATIVE_GATEWAY_PROTOCOL_VERSION,
  NATIVE_GATEWAY_CAPABILITIES,
  parseNativeGatewayCoreLaunch,
  nativeGatewaySourceIdentityPath,
} from '@botmux-ai/native-gateway-sdk/protocol';

const launch = parseNativeGatewayCoreLaunch(process.env.BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH);
```

A launch descriptor is exactly `{ schemaVersion: 1, command, args }`. `command` must be absolute; `args` must contain at least one non-empty string, and no string may contain NUL. Unknown fields, relative executables and shell command lines are rejected. The SDK passes `command` and `args` directly to `spawn(..., { shell: false })`; it never resolves a `dist/`/`src/` layout itself.

The runtime route builders and constants come from Botmux's canonical `native-gateway-contract.ts`. Four response shells whose declarations depend on the complete daemon session model (`NativeGatewayAskSnapshot`, `NativeGatewayAsksResponse`, `NativeGatewayProgressResponse`, `NativeGatewayReminderStateResponse`) are not yet exported by the standalone type facade. Their routes remain available; a future portable leaf for those models can add the types without changing the wire protocol.

## Authenticated client

```ts
import {
  NativeGatewayCoreClient,
  generateNativeGatewayCoreCredential,
} from '@botmux-ai/native-gateway-sdk';

const credential = generateNativeGatewayCoreCredential();
const client = new NativeGatewayCoreClient({
  url: 'http://127.0.0.1:19222',
  credential,
  expectedPid: childPid,
  expectedBotId: 'local_example',
});

const identity = await client.prove(); // authenticate identity + this keep-alive socket
await client.sourceIdentity();         // same socket, pinned to identity.bootInstanceId
await client.trigger(triggerRequest);
const result = await client.result(sessionId, triggerId);
await client.interrupt(sessionId, triggerId);
```

The URL must be exactly an `http://127.0.0.1:<port>` root. A dedicated 43–256 character base64url credential is mandatory. The HMAC timestamp/nonce/signature and method+pathname+port binding are identical to Botmux `signCliAuth` + `cliAuthBind`. Requests use direct `node:http` loopback I/O: no DNS, global `fetch`, proxy environment, redirect, or Dashboard-secret fallback.

Request authentication alone is not core identity. Every native-core JSON response, including `sourceIdentity` and business operations, carries `x-botmux-native-gateway-core-proof`: a domain-separated HMAC over the request timestamp/nonce, method, pathname, actual listening port and exact response bytes. `prove()` verifies it before parsing identity and binds the accepted boot to that actual keep-alive socket. Every business operation must reuse that socket and verify its own response proof. A socket close, replacement, proof failure or malformed business response invalidates the cached boot; after a reconnect, the caller must explicitly `prove()` before any business body can be sent. The SDK never automatically replays a request. Existing body fields remain unchanged and older consumers may ignore the additive header; bare cores without a native credential are not accepted by this managed client.

`prove()` validates `coreOnly`, exact expected PID/bot ID, non-empty process birth and boot, protocol v1, a valid unique capability list, and the client-required capabilities. Every other call requires proof and sends `x-botmux-expected-core-boot`. Responses are bounded to 1 MiB. Definitive 4xx responses except 408/429 throw `NativeGatewayCoreRejectedError`; network errors, malformed responses, 408/429 and 5xx throw `NativeGatewayCoreUnavailableError`. The SDK never retries a request automatically.

## Managed core

```ts
const handle = await startNativeGatewayManagedCore(settings, launch, {
  generation: { file: generationFile, configId },
  prove: async input => {
    await new NativeGatewayCoreClient({
      url: input.url,
      credential: input.credential,
      expectedPid: input.pid,
      expectedBotId: input.botId,
      signal: input.signal,
    }).prove();
  },
});
// Later; idempotent, SIGTERM then bounded SIGKILL.
await handle.stop();
```

The launcher:

- projects the base environment by removing inherited `BOTMUX_*` (except the repository's sole `BOTMUX_FENCED_RUN` safety-fence marker), Botmux session/workflow markers, native IM namespaces/credentials, CLI-home pointers and runtime-loader hooks, then adds only explicit safe Core settings;
- generates a fresh random credential after that projection and never writes it to generation records or logs;
- reclaims a recorded orphan before spawning, checks both `127.0.0.1` and `0.0.0.0` port availability, directly spawns the descriptor, and waits for the exact core-only ready line;
- requires durable gateway/core birth records and the authenticated `prove` callback before returning a handle;
- owns only its newly spawned child, reports unexpected post-ready exit, and performs idempotent bounded stop/startup cleanup.

Generation recovery requires matching `configId`, a proven-gone previous gateway, double-sampled core birth and PID namespace, a core-only command line, and a consistent same-PID core descriptor when present. New records add a random `generationId` so an old exit handler cannot delete a newer same-PID record. Corrupt/unverifiable state fails closed. Startup cleanup deletes a record only after confirmed cleanup; a stop/cleanup failure preserves it for the next reclaim. Legacy local-time `lstart` mismatches are unverifiable rather than proof of PID reuse. Reads are bounded regular files with no leaf-symlink following; writes are 0600, fsynced and atomic. Legacy records without `generationId` remain readable.

### Host obligations and limits

- The host must supply its stable `configId`, canonical absolute paths, and generation file, and must hold the connection instance lock for the entire reclaim→spawn→run→stop lifetime. The SDK does not implement that lock or prove directory ownership.
- Environment projection is a security-oriented denylist, not a general-purpose sandbox or a complete allowlist. The core entry must still remove its credential from `process.env`, skip dotenv reintroduction, and apply its own second-stage session scrub. Source-Bun launches add `--no-env-file --config=<empty config>`; compiled Botmux binaries are built with `autoloadBunfig: false` so project preload code cannot run before that scrub. Dotenv autoload remains enabled for the plugin supervisor; each managed-core launch supplies its own `--no-env-file --config=<empty config>` fence.
- `logFds` are optional caller-owned descriptors. Opening, rotation, permissions and closing remain with the host; the SDK does not close them.
- PID birth/namespace/cmdline checks narrow PID-reuse races but are not an atomic pidfd. Signals still have the same small TOCTOU window as the existing launcher. Only the leader child is stopped; no process group is killed.
- Linux uses boot-id plus `/proc` starttime. Windows uses `Win32_Process.CreationDate`. POSIX uses versioned UTC `ps lstart` for new records and legacy local-time rendering for old ones. Platforms where these probes are unavailable fail closed; the optional Darwin libproc bridge is not bundled.
- `portProbe` and process runtime are injectable embedding/test seams. The default port check is not an atomic reservation; the core must bind-or-fail and the final authenticated proof remains mandatory.
- Sending/delivery uncertainty and any replay policy belong to the gateway plugin. The managed-core API does not replay turns or network effects.

## Build and package verification

From the Botmux repository:

```sh
node scripts/build-native-gateway-sdk.mjs
node scripts/test-native-gateway-sdk.mjs
```

The test script builds, packs, installs the tarball with scripts disabled in a temporary directory, exercises ESM/CJS root and subpath exports, runs client and managed-core smoke, and compiles an external TypeScript consumer without `skipLibCheck`.

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

const id = z.string().regex(/^[1-9]\d{0,31}$/);
const profileSchema = z.object({
  baseUrl: z.string().url().transform(value => new URL(value)).refine(url =>
    url.protocol === 'https:' && url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash,
  ).transform(url => url.origin),
  domain: z.string().regex(/^[a-zA-Z0-9_-]+;v[0-9]+$/),
  managedAgentId: id,
  managedAgentVersionId: id.optional(),
  larkAppId: z.string().regex(/^cli_[\w-]+$/),
  userOpenId: z.string().regex(/^ou_[\w-]+$/),
  jwt: z.string().regex(/^[\w-]+\.[\w-]+\.[\w-]+$/),
}).strict().transform(profile => {
  // The gateway verifies the signature. Pin the personal principal locally
  // so rotating the token cannot silently change who runs the next turn.
  const claims = z.object({ type: z.literal('person_account'), sub: z.string().min(1) })
    .parse(JSON.parse(Buffer.from(profile.jwt.split('.')[1], 'base64url').toString('utf8')));
  return { ...profile, subject: claims.sub };
});

export type TMatesProfile = z.infer<typeof profileSchema>;

// Only static diagnostics may reach the protocol. In particular, error bodies,
// prompts, profile contents, URLs and validation errors are never forwarded.
export class TMatesError extends Error {
  constructor(readonly code: string, message: string, readonly transient = false, readonly rejected = false) {
    super(message);
  }
}

export function readProfile(path: string | undefined): TMatesProfile {
  try {
    if (!path || !isAbsolute(path)) throw new Error();
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > 65536 || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077)))) {
        throw new Error();
      }
      return profileSchema.parse(JSON.parse(readFileSync(fd, 'utf8')));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new TMatesError('tmates_profile', 'Check TMATES_BOT_PROFILE (absolute path, private file, valid settings).', false, true);
  }
}

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// These failures occur before the HTTP request is written: connect/DNS errors,
// and TLS certificate verification (the handshake aborts before the request
// bytes are sent). Bun surfaces the code on the error itself; Node's fetch wraps
// it as `TypeError: fetch failed` with `cause.code`. Timeouts, resets and
// aborts are excluded because the request may already have been sent.
const PRE_SEND_NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EACCES', 'EPERM',
]);
const PRE_SEND_CODE_PREFIXES = [
  'CERT_', 'DEPTH_ZERO_', 'SELF_SIGNED_CERT', 'ERR_TLS_CERT_', 'UNABLE_TO_VERIFY', 'UNABLE_TO_GET_ISSUER',
];

export function isProvablyUnsentNetworkError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string'
        && (PRE_SEND_NETWORK_CODES.has(code) || PRE_SEND_CODE_PREFIXES.some(prefix => code.startsWith(prefix)))) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function binding(profile: TMatesProfile): string {
  const { baseUrl, managedAgentId, managedAgentVersionId, larkAppId, userOpenId } = profile;
  return digest(JSON.stringify([baseUrl, profile.domain, profile.subject, managedAgentId, managedAgentVersionId, larkAppId, userOpenId]));
}

const runSchema = z.object({
  id, managedAgentId: id, managedAgentVersionId: id.nullish(),
  displayStatus: z.string(),
  queuedInputs: z.array(z.unknown()).nullish(),
  error: z.unknown().optional(),
  data: z.object({
    errors: z.array(z.unknown()).nullish(),
    status: z.string().nullish(),
    toolcalls: z.array(z.unknown()).nullish(),
    messages: z.array(z.object({
      createdAt: z.string().nullish(), updatedAt: z.string().nullish(),
      isError: z.boolean().nullish(), isTransfer: z.boolean().nullish(), isServerMessage: z.boolean().nullish(),
      id: z.string().min(1), from: z.array(z.string()), content: z.string().nullish(), notice: z.unknown().optional(),
    })).nullish(),
    tunnels: z.array(z.object({
      type: z.string(), id: z.string(), createdAt: z.string().nullish(), hilTunnel: z.unknown().optional(),
    })).nullish(),
  }).nullish(),
});
export type Run = z.infer<typeof runSchema>;

async function boundedJson(response: Response): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  if (!response.body) throw new Error();
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > 16 * 1024 * 1024) throw new TMatesError('tmates_size', 'TMates run history is too large.');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export class TMatesClient {
  readonly binding: string;
  private readonly target: Pick<TMatesProfile, 'managedAgentId' | 'managedAgentVersionId'>;
  readonly actor: { requestLarkAppId: string; requestUserOpenId: string; senderType: 'user' };
  constructor(private readonly profile: () => TMatesProfile) {
    const config = profile();
    this.binding = binding(config);
    this.target = { managedAgentId: config.managedAgentId, managedAgentVersionId: config.managedAgentVersionId };
    this.actor = { requestLarkAppId: config.larkAppId, requestUserOpenId: config.userOpenId, senderType: 'user' };
  }

  // Read the credential on each request so atomic rotation needs no restart.
  // A profile switch must never redirect a live run to a different agent.
  private async post(action: string, body: object): Promise<unknown> {
    const config = this.profile();
    if (binding(config) !== this.binding) {
      throw new TMatesError('tmates_profile_changed', 'TMates profile changed. Restore the original settings.', false, true);
    }
    try {
      const response = await fetch(config.baseUrl + '/run/' + action, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { 'content-type': 'application/json', domain: config.domain, 'x-jwt-token': config.jwt },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new TMatesError('tmates_http', `TMates ${action} returned HTTP ${response.status}.`,
          response.status === 429 || response.status >= 500, [400, 401, 403, 404, 422, 429].includes(response.status));
      }
      const result = z.object({ success: z.boolean(), data: z.unknown() }).parse(await boundedJson(response));
      if (!result.success) throw new TMatesError('tmates_rejected', `TMates rejected ${action}. Check access and run state.`, false, true);
      return result.data;
    } catch (error) {
      if (error instanceof TMatesError) throw error;
      if (isProvablyUnsentNetworkError(error)) {
        // Definite pre-send failure: the caller may safely clear its in-flight
        // create marker and report a normal failure instead of an ambiguous wedge.
        throw new TMatesError('tmates_network', `No valid response to TMates ${action}.`, true, true);
      }
      throw new TMatesError('tmates_network', `No valid response to TMates ${action}.`, true);
    }
  }

  async create(prompt: string, model?: string, effort?: string): Promise<string> {
    const { managedAgentId, managedAgentVersionId } = this.target;
    const result = await this.post('create', {
      managedAgentId, managedAgentVersionId, prompt, notificationMuted: true, createdFrom: 'botmux',
      runModel: model || undefined, runEffort: effort || undefined,
    });
    return z.object({ id }).parse(result).id;
  }

  async detail(runId: string, includeToolCalls = false): Promise<Run> {
    const run = runSchema.parse(await this.post('detail', {
      // Tool payloads can be large and private. Only a pending form requires them.
      runId, include_keys: ['status', 'messages', 'tunnels', 'errors', ...(includeToolCalls ? ['toolcalls'] : [])],
    }));
    const { managedAgentId, managedAgentVersionId } = this.target;
    if (run.id !== runId || run.managedAgentId !== managedAgentId ||
        (managedAgentVersionId && run.managedAgentVersionId !== managedAgentVersionId)) {
      throw new TMatesError('tmates_mismatch', 'TMates returned an unexpected run or agent.');
    }
    return run;
  }

  input(runId: string, content: string, tunnelId?: string) {
    return this.post('input', { runId, content, tunnelId });
  }

  awaken(runId: string, content: string) {
    return this.post('awaken', { runId, initialInput: { content, resetContext: false } });
  }

  stop(runId: string) { return this.post('stop', { runId }); }
  exit(runId: string) { return this.post('exit', { runId }); }
}

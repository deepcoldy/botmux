/**
 * 零注入的能力判断（纯函数，浏览器与服务端共用：Dashboard 的 Bot 配置页按当前
 * CLI / 后端 / 沙盒实时计算开关是否可用，不依赖 daemon 下发的快照）。
 * 不得 import bot-registry 等 node 模块；core/prompt-injection.ts 重新导出。
 */
import {
  isStructuredBridgeSpawnOnlyCli,
  supportsTranscriptReplyDelivery,
  supportsZeroPromptStructuredBridge,
} from '../services/structured-bridge-clis.js';

export type ZeroPromptSandboxValue = boolean | 'off' | 'readonly' | 'oncall' | 'scratch';

export interface DoubaoTransportCapabilityOpts {
  /** Explicit transport resolved from the frozen session environment. */
  doubaoTransport?: 'terminal' | 'acp';
  /** Bot/session env overlay, used when no explicit transport field is supplied. */
  env?: Record<string, string>;
}

function doubaoAcpFinalChannel(opts?: DoubaoTransportCapabilityOpts): boolean {
  return (opts?.doubaoTransport ?? (opts?.env?.DOUBAO_BOTMUX_TRANSPORT === 'acp' ? 'acp' : 'terminal')) === 'acp';
}

/** Whether a spawn runs in the full-root COW scratch sandbox (as opposed to
 *  the deny-by-default oncall bwrap). Scratch bind-mounts a merged overlay as
 *  the container root and does NOT honor the adapter authPaths directory
 *  binds, so transcripts written under it live in the upper/merged tree. */
export function isScratchSandbox(opts?: {
  sandbox?: ZeroPromptSandboxValue;
  readIsolation?: boolean;
}): boolean {
  return opts?.sandbox === 'scratch';
}

/** Reuse the final-reply capability, rather than maintaining a second CLI
 * allowlist. Remote backends have their own prompt/decorate contracts.
 *
 * Two harvest channels qualify:
 *  - the ordinary transcript-reply CLIs (claude-code via its own bridge + the
 *    structured ALWAYS set), which deliver finals in every injection mode;
 *  - the zero-prompt-only structured CLI (antigravity), whose bridge activates
 *    ONLY while promptInjection:'none' — in default mode it answers via
 *    `botmux send` instead. (cursor used to be listed here; since #932 its
 *    bridge is part of the ALWAYS set — default mode harvests send-less turns
 *    with the send-marker gate, though it is still suppressed under scratch.)
 *
 * Sandbox: cursor/antigravity/doubao are supported under the oncall bwrap
 * sandbox (and read isolation / the BOTMUX_SANDBOX switch) — their adapters
 * declare the whole `~/.cursor` / `~/.gemini` /
 * `~/.local/share/doubao_cli` tree as readWrite authPaths, which bind-mount
 * the REAL host directories, so the daemon tails the same files the CLI
 * writes (this also keeps cursor's store.db fcntl locks working).
 *
 * The full-root COW `sandbox: 'scratch'` mode is rejected for these three
 * host-file bridges for now: it bind-mounts a merged overlay as / and ignores
 * authPaths, so their transcripts land in the upper/merged tree. Doubao ACP is
 * the explicit exception: its runner final uses OSC control frames instead of
 * a host-side transcript and remains available there.
 *
 * terminal doubao is rejected under scratch despite being an ALWAYS-bridge CLI:
 * #2828 made transcript its DEFAULT reply mode, and its
 * `agent_mode/<uid>/workspace/.sessions` tree has no scratch host-view
 * mapping (only codex/trae get an env redirect and claude a data-dir remap),
 * so under scratch both the first-turn id capture and transcript harvest
 * resolve nothing — the reply-delivery capability gate rejects the same
 * combination independently. ACP's authoritative runner final does not read
 * that tree, so only the terminal transport has this restriction.
 *
 * This capability predicate only sees the CONFIG/session value, so the
 * machine-wide `BOTMUX_SANDBOX=scratch` switch (which is not materialised into
 * cfg) is enforced separately by an authoritative throw in spawnCli after it
 * resolves the real mode via resolveSandboxMode.
 *
 * Backend: antigravity additionally rejects the `zmx` backend. Its held
 * provisional final is released only by the quiet-tick viewport gate, and
 * screen evidence is deliberately non-authoritative under zmx
 * (backendScreenEvidenceIsAuthoritativeForMutation) — the final would then be
 * held until the next user turn at best. cursor is unaffected (it emits the
 * final immediately rather than through that gate). */
const ZERO_PROMPT_LOCAL_BACKENDS = ['tmux', 'herdr', 'zellij', 'zmx', 'hc'] as const;

export type ZeroPromptUnsupportedReason =
  | 'cli_unsupported'
  | 'backend_unsupported'
  | 'scratch_unsupported_for_cli'
  | 'oncall_unsupported_for_cli'
  | 'zmx_unsupported_for_antigravity';

export interface ZeroPromptSupportOpts extends DoubaoTransportCapabilityOpts {
  backendType?: string; codexRpcInput?: boolean;
  sandbox?: ZeroPromptSandboxValue;
  readIsolation?: boolean;
}

/** Why zero injection is unavailable for this CLI / backend / sandbox combo,
 *  checked in the order below; null = supported. The Dashboard uses the reason
 *  to say WHAT to change instead of one generic "unsupported" line. */
export function zeroPromptInjectionUnsupportedReason(
  cliId: string | undefined,
  opts?: ZeroPromptSupportOpts,
): ZeroPromptUnsupportedReason | null {
  const localTranscript = (supportsTranscriptReplyDelivery(cliId) && !isStructuredBridgeSpawnOnlyCli(cliId))
    || supportsZeroPromptStructuredBridge(cliId);
  if (!localTranscript) return 'cli_unsupported';
  if (opts?.backendType
    && !ZERO_PROMPT_LOCAL_BACKENDS.includes(opts.backendType as typeof ZERO_PROMPT_LOCAL_BACKENDS[number])) {
    return 'backend_unsupported';
  }
  if ((cliId === 'cursor' || cliId === 'antigravity' || (cliId === 'doubao' && !doubaoAcpFinalChannel(opts))) && isScratchSandbox(opts)) {
    return 'scratch_unsupported_for_cli';
  }
  if ((opts?.sandbox === true || opts?.sandbox === 'oncall') && !ZERO_PROMPT_ONCALL_HOST_VIEW_TRANSCRIPT_CLI_IDS.has(cliId!)) {
    return 'oncall_unsupported_for_cli';
  }
  if ((cliId === 'antigravity' || (cliId === 'doubao' && doubaoAcpFinalChannel(opts))) && opts?.backendType === 'zmx') {
    return cliId === 'antigravity' ? 'zmx_unsupported_for_antigravity' : 'backend_unsupported';
  }
  return null;
}

export function supportsZeroPromptInjection(cliId: string | undefined, opts?: ZeroPromptSupportOpts): boolean {
  return zeroPromptInjectionUnsupportedReason(cliId, opts) === null;
}

/** Per-bot options that can make transcript delivery unusable even when the
 *  CLI itself harvests transcripts. Lives in this leaf module (no
 *  bot-registry/config-store deps) so config-write invariants can reuse the
 *  exact same predicate without closing an import cycle back through
 *  core/reply-delivery → bot-registry (a cycle bun rejects at module link
 *  time: "Export named 'resolveReplyDelivery' not found"). */
export interface TranscriptDeliveryCapabilityOpts extends DoubaoTransportCapabilityOpts {
  sandbox?: ZeroPromptSandboxValue;
  /** Effective CLI-child XDG plus the HOST HOME used for oncall mount aliases. */
  xdgDataHome?: string;
  homeDir?: string;
}

export interface OpenCodeTranscriptEnvOverrides {
  env?: Record<string, string>;
  envUnset?: readonly string[];
}

/** Resolve only the two values that decide whether OpenCode's host-side bridge
 * and its oncall authPaths still name the same data root. Set wins over unset,
 * matching session-env normalization; no other bot environment is consulted. */
export function openCodeTranscriptEnvironment(
  base: Record<string, string | undefined>,
  overrides?: OpenCodeTranscriptEnvOverrides,
): Pick<TranscriptDeliveryCapabilityOpts, 'xdgDataHome' | 'homeDir'> {
  const readXdg = (): string | undefined => {
    if (overrides?.env && Object.prototype.hasOwnProperty.call(overrides.env, 'XDG_DATA_HOME')) return overrides.env.XDG_DATA_HOME;
    if (overrides?.envUnset?.includes('XDG_DATA_HOME')) return undefined;
    return base.XDG_DATA_HOME;
  };
  // oncall replaces the child HOME with the canonical HOST home. A configured
  // HOME=/other plus matching XDG=/other/.local/share is therefore NOT the
  // adapter's declared ~/.local/share mount; only the host base HOME is a valid
  // lexical alias here. Unknown symlink aliases conservatively fall back to send.
  return { xdgDataHome: readXdg(), homeDir: base.HOME };
}

function oncallOpenCodeDataRootIsHostMounted(
  cliId: string,
  opts?: TranscriptDeliveryCapabilityOpts,
): boolean {
  if (cliId !== 'opencode' && cliId !== 'opencode2') return true;
  const normalize = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed ? trimmed.replace(/\/+$/, '') || '/' : trimmed;
  };
  const xdg = normalize(opts?.xdgDataHome);
  if (!xdg) return true;
  const normalizedHome = normalize(opts?.homeDir);
  const home = normalizedHome === '/' ? '' : normalizedHome;
  // These are lexical aliases of the adapter's declared ~/.local/share mount.
  // Any other XDG root is a different host path: fail closed rather than tell
  // the model not to send while the bridge polls a host file the CLI never wrote.
  return xdg === '~/.local/share' || (home !== undefined && xdg === `${home}/.local/share`);
}

/** Whether `replyDelivery: transcript` works for this CLI under its sandbox
 *  configuration.
 *
 *  Full-root COW scratch: only codex/trae get an env redirect to the merged
 *  host view and claude a data-dir remap. Other host-file transcript CLIs
 *  (cursor's agent-transcript mirror, terminal doubao's
 *  `agent_mode/<uid>/workspace/.sessions` tree, grok/pi/omp/ebsd/coco/hermes/mtr
 *  session stores) live in the merged overlay the host-side bridge cannot read.
 *  Doubao ACP is transport-aware and exempt because its final arrives over the
 *  runner control channel rather than through any of those files. Enabling the
 *  transcript envelope there would steer the model away from `botmux send`
 *  while harvest produced nothing — a fully silent turn — so they fall back to
 *  `send` (see SCRATCH_HOST_VIEW_TRANSCRIPT_CLI_IDS). The oncall bwrap has the
 * same failure mode whenever the adapter has no host-state mount: hermes has no
 * `authPaths`, so its `~/.hermes/state.db` would exist only in the sandbox's
 * tmpfs. Oncall therefore also uses an allowlist (see
 * ONCALL_HOST_VIEW_TRANSCRIPT_CLI_IDS); don't add Hermes until a per-bot isolated
 * host-state mount exists. */
export function supportsTranscriptReplyDeliveryForBot(
  cliId: string | undefined,
  opts?: TranscriptDeliveryCapabilityOpts,
): boolean {
  if (!supportsTranscriptReplyDelivery(cliId)) return false;
  // ACP runner finals arrive over its control channel, not a host-side file.
  if (isScratchSandbox(opts) && !(cliId === 'doubao' && doubaoAcpFinalChannel(opts))
    && !SCRATCH_HOST_VIEW_TRANSCRIPT_CLI_IDS.has(cliId!)) return false;
  if ((opts?.sandbox === true || opts?.sandbox === 'oncall') && !ONCALL_HOST_VIEW_TRANSCRIPT_CLI_IDS.has(cliId!)) return false;
  if ((opts?.sandbox === true || opts?.sandbox === 'oncall')
    && !oncallOpenCodeDataRootIsHostMounted(cliId!, opts)) return false;
  return true;
}

/** CLIs whose oncall sandbox exposes the CLI's state directory to the host-side
 * transcript bridge (or, for atomcode/qodercli, delivers finals directly over
 * its runner OSC 777 `final` control channel without relying on host-side file
 * polling). Every listed non-claude adapter declares `authPaths`; claude-code
 * instead uses its dedicated data-dir remap. Hermes deliberately has no entry:
 * its adapter declares no mount, so `~/.hermes/state.db` would be written only
 * into the sandbox's private tmpfs. An allowlist makes a newly added transcript
 * CLI without host-state mounts fall back to `send` by default. */
export const ONCALL_HOST_VIEW_TRANSCRIPT_CLI_IDS: ReadonlySet<string> = new Set([
  'claude-code', 'atomcode', 'codex', 'traex', 'coco', 'mtr', 'pi', 'oh-my-pi', 'ebsd', 'grok', 'cursor', 'doubao', 'nca', 'codebuddy', 'qodercli', 'onlyloops', 'opencode', 'opencode2',
]);

/** Zero-injection has one extra transcript-capable CLI: antigravity only
 * harvests in zero-prompt mode and has its own host-state mount, so it must not
 * be rejected by the ordinary replyDelivery allowlist above. */
const ZERO_PROMPT_ONCALL_HOST_VIEW_TRANSCRIPT_CLI_IDS: ReadonlySet<string> = new Set([
  ...ONCALL_HOST_VIEW_TRANSCRIPT_CLI_IDS, 'antigravity',
]);

/** CLIs whose final reply the host worker can still capture under the full-root
 *  COW scratch sandbox: the worker points CODEX_HOME / TRAE_HOME at the merged
 *  host view, the claude bridge receives the remapped data dir, and AtomCode /
 *  Qoder CLI deliver their authoritative per-turn final over the runner PTY
 *  OSC stream rather than host-side file tailing (independent of host
 *  filesystem COW overlays). Doubao ACP has the same runner-channel property
 *  and is admitted by the explicit transport check above. Other transcript
 *  CLIs (cursor, terminal doubao, grok, pi, oh-my-pi, ebsd, coco, hermes, mtr) locates its files from the real host
 *  home, which never sees the overlay's writes — a transcript prompt there
 *  would tell the model not to send while nothing is harvested. An allowlist,
 *  so a newly added transcript CLI starts out falling back to `send` under
 *  scratch instead of silently. */
export const SCRATCH_HOST_VIEW_TRANSCRIPT_CLI_IDS: ReadonlySet<string> = new Set([
  'claude-code', 'atomcode', 'codex', 'traex', 'qodercli', 'onlyloops',
]);

/** Config-write gate (bot-config-invariants): explicit `transcript` + scratch is
 *  refused for these two only. They were refused since #2828; the other CLIs
 *  that {@link supportsTranscriptReplyDeliveryForBot} now also rules out under
 *  scratch fall back to `send` at runtime instead — refusing them at write time
 *  would lock every later edit of an existing bots.json entry of that shape. */
export function scratchRefusesExplicitTranscript(cliId: string | undefined, opts?: DoubaoTransportCapabilityOpts): boolean {
  return cliId === 'cursor' || (cliId === 'doubao' && !doubaoAcpFinalChannel(opts));
}

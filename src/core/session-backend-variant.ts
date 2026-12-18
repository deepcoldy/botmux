type BackendVariant = 'standard' | 'max';

interface VariantSession {
  cliId?: string;
  modelBackendVariant?: BackendVariant;
  cliLaunchSnapshot?: { cliId: string; modelBackendVariant?: BackendVariant | null };
  adoptedFrom?: unknown;
  dispatchLaunchSpec?: unknown;
}

/** An absent legacy TraeX variant inherits the bot's explicit choice rather
 * than an unrelated terminal's shared default. Explicit session/entry choices
 * remain frozen; other CLIs and adopted/dispatch sessions keep their behavior. */
export function resolveSessionBackendVariant(
  session: VariantSession,
  bot: { cliId?: string; modelBackendVariant?: BackendVariant },
): BackendVariant | undefined {
  const selected = session.cliLaunchSnapshot;
  if (selected) return selected.modelBackendVariant ?? undefined;
  if (session.modelBackendVariant !== undefined) return session.modelBackendVariant;
  if (session.adoptedFrom || session.dispatchLaunchSpec) return undefined;
  const cliId = session.cliId ?? bot.cliId;
  return cliId === 'traex' && bot.cliId === 'traex' ? bot.modelBackendVariant : undefined;
}

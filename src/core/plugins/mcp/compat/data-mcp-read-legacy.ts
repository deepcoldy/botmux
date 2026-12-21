/**
 * LEGACY READ COMPATIBILITY ONLY. Kept separate from the SQL/tool projector so
 * read-only Store consumers do not load domain validation code.
 * Removal condition: no readable protected-result index still lacks an explicit
 * context.readProtection for this legacy plugin.
 */
export function legacyProtectedResultReadPolicy(
  pluginId: string,
): { resourceOpaque: boolean; cardTitleOnly: boolean } | undefined {
  return pluginId === 'data-mcp'
    ? { resourceOpaque: true, cardTitleOnly: true }
    : undefined;
}

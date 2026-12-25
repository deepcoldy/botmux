/**
 * Pure privilege-boundary predicates separating the local host owner
 * (`legacyAuthed`) from platform co-managers (`dashboard:manage`).
 *
 * Platform co-managers may maintain operational settings, schedules, and groups,
 * but MUST NOT execute arbitrary host commands, alter host plugin runtime/code
 * loading, or modify host execution/credential boundaries.
 */

/**
 * Returns true when a schedule create/update body mutates a host Bash
 * precondition (`preconditionScript`, `preconditionFilePath`, or enabling /
 * toggling `preconditionEnabled`).
 *
 * On `create`, an explicit `preconditionEnabled: false` with no script/file is
 * treated as a no-op (matching the create form default) so co-managers can
 * still create ordinary scheduled tasks.
 */
export function hasSchedulePreconditionMutation(
  body: Record<string, unknown>,
  operation: 'create' | 'update',
): boolean {
  if (Object.hasOwn(body, 'preconditionScript')) return true;
  if (Object.hasOwn(body, 'preconditionFilePath')) return true;
  if (Object.hasOwn(body, 'preconditionEnabled')) {
    return operation === 'update' || body.preconditionEnabled !== false;
  }
  return false;
}

const HOST_OWNER_ONLY_PLUGIN_ROUTES: readonly RegExp[] = [
  /^\/api\/plugins\/[^/]+\/settings$/,
  /^\/api\/plugins\/[^/]+\/pin$/,
  /^\/api\/plugins\/[^/]+\/global$/,
  /^\/api\/plugins\/[^/]+\/bots\/[^/]+$/,
  /^\/api\/plugins\/[^/]+\/services\/(start|stop|restart)$/,
];

/**
 * Returns true for `/api/plugins/*` management endpoints that load plugin
 * server modules, alter plugin config/bindings, or start/stop host plugin
 * services. Read-only `GET /api/plugins` remains accessible to co-managers.
 */
export function isHostOwnerOnlyPluginManagementRoute(
  method: string,
  pathname: string,
): boolean {
  if (method === 'GET' && pathname === '/api/plugins') return false;
  return HOST_OWNER_ONLY_PLUGIN_ROUTES.some(pattern => pattern.test(pathname));
}

/** Riff config keys editable via Dashboard `PUT /api/bot-riff`; all other keys are hidden and preserved untouched. */
export const RIFF_UI_EDITABLE_KEYS: ReadonlySet<string> = new Set([
  'baseUrl',
  'sandboxCluster',
  'agent',
  'model',
  'reasoningEffort',
  'jwtEnv',
  'systemPrompt',
  'setupCommands',
]);

/** Only accept UI-editable Riff fields from `PUT /api/bot-riff`; hidden host-execution / credential keys stay untouched. */
export function pickRiffEditableFields(raw: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(raw).filter(([k]) => RIFF_UI_EDITABLE_KEYS.has(k)));
}

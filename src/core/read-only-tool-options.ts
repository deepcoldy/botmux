export const READ_ONLY_TOOL_KEYS = [
  'workspaceCode', 'chatHistory', 'larkRead', 'ghRead', 'extensionsRead', 'webRead',
] as const;

export type ReadOnlyToolKey = typeof READ_ONLY_TOOL_KEYS[number];
export type ReadOnlyToolOptions = Record<ReadOnlyToolKey, boolean>;

export const DEFAULT_READ_ONLY_TOOLS: Readonly<ReadOnlyToolOptions> = Object.freeze({
  workspaceCode: true,
  chatHistory: true,
  larkRead: true,
  ghRead: true,
  extensionsRead: true,
  webRead: true,
});

export interface ReadOnlyExtensionConfig {
  /** Stable, model-visible identifier. */
  name: string;
  /** Administrator-pinned absolute executable path. */
  executable: string;
  /** operation -> fixed argv prefix; callers may append safe positional IDs. */
  commands: Record<string, readonly string[]>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Undefined means "not configured"; an explicitly empty object still means
 * the documented all-enabled preset. Unknown keys are rejected so a typo can
 * never silently disable a security boundary. */
export function normalizeReadOnlyToolOptions(input: unknown): ReadOnlyToolOptions | undefined {
  if (input === undefined) return undefined;
  if (!isPlainObject(input)) throw new Error('readOnlyTools must be an object');
  for (const key of Object.keys(input)) {
    if (!(READ_ONLY_TOOL_KEYS as readonly string[]).includes(key)) {
      throw new Error(`readOnlyTools.${key} is not a supported read-only tool category`);
    }
  }
  const result = {} as ReadOnlyToolOptions;
  for (const key of READ_ONLY_TOOL_KEYS) {
    const value = input[key];
    if (value !== undefined && typeof value !== 'boolean') throw new Error(`readOnlyTools.${key} must be boolean`);
    result[key] = value ?? true;
  }
  return result;
}

export function effectiveReadOnlyToolOptions(input: ReadOnlyToolOptions | undefined): ReadOnlyToolOptions {
  return { ...(input ?? DEFAULT_READ_ONLY_TOOLS) };
}

function validName(value: string): boolean {
  return /^[a-z][a-z0-9-]{0,39}$/.test(value);
}

const GENERIC_INTERPRETERS = new Set([
  'sh', 'bash', 'dash', 'zsh', 'fish', 'env', 'node', 'bun', 'python', 'python3', 'ruby', 'perl',
]);

/** Administrator-authored extension declarations are validated at the config
 * boundary; runtime repeats executable canonicalization immediately before exec. */
export function normalizeReadOnlyExtensions(input: unknown): ReadOnlyExtensionConfig[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length > 16) throw new Error('readOnlyExtensions must be an array of at most 16 entries');
  const names = new Set<string>();
  return input.map((raw, index) => {
    if (!isPlainObject(raw)) throw new Error(`readOnlyExtensions[${index}] must be an object`);
    if (Object.keys(raw).some(key => !['name', 'executable', 'commands'].includes(key))) {
      throw new Error(`readOnlyExtensions[${index}] contains an unknown key`);
    }
    const { name, executable, commands } = raw;
    if (typeof name !== 'string' || !validName(name)) throw new Error(`readOnlyExtensions[${index}].name is invalid`);
    if (names.has(name)) throw new Error(`readOnlyExtensions contains duplicate name ${name}`);
    names.add(name);
    if (typeof executable !== 'string' || !executable.startsWith('/') || executable.includes('\0') || /[\r\n]/.test(executable)) {
      throw new Error(`readOnlyExtensions[${index}].executable must be an absolute path`);
    }
    const executableName = executable.split('/').at(-1) ?? '';
    if (GENERIC_INTERPRETERS.has(executableName)) {
      throw new Error(`readOnlyExtensions[${index}].executable must not be a shell or generic interpreter`);
    }
    if (!isPlainObject(commands) || Object.keys(commands).length === 0 || Object.keys(commands).length > 32) {
      throw new Error(`readOnlyExtensions[${index}].commands must contain 1..32 operations`);
    }
    const normalizedCommands: Record<string, readonly string[]> = {};
    for (const [operation, prefix] of Object.entries(commands)) {
      if (!validName(operation)) throw new Error(`readOnlyExtensions[${index}].commands.${operation} is invalid`);
      if (!Array.isArray(prefix) || prefix.length === 0 || prefix.length > 16
        || !prefix.every(arg => typeof arg === 'string' && arg.length > 0 && !arg.includes('\0')
          && !/[\r\n]/.test(arg) && new TextEncoder().encode(arg).length <= 2048)) {
        throw new Error(`readOnlyExtensions[${index}].commands.${operation} must be a safe argv prefix`);
      }
      normalizedCommands[operation] = [...prefix] as string[];
    }
    return { name, executable, commands: normalizedCommands };
  });
}

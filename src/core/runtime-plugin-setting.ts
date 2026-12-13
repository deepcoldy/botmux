/**
 * The configured BOTMUX_RUNTIME_PLUGIN path, or undefined when the hook is off.
 * Blank and whitespace-only values mean "unset": the fleet lifecycle snapshot
 * carries every key as a string, empty when not configured
 * (cli/daemon-lifecycle-env.ts).
 */
export function runtimePluginSetting(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.BOTMUX_RUNTIME_PLUGIN?.trim();
  return value && value !== 'off' ? value : undefined;
}

/**
 * Whether this process runs under a configured runtime plugin. The daemon
 * reads its own env (the worker deletes the variable after reading it), so
 * daemon-side pre-spawn work that would bypass the plugin checks this.
 */
export function runtimePluginActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimePluginSetting(env) !== undefined;
}

/**
 * The runtime plugin is an external execution layer and the built-in file
 * sandbox is a second one around the same CLI; stacking them conflicts on
 * mounts, env and process tree. The resolved sandbox mode is `off` for every
 * path that does not isolate (including the global switch), so only a
 * non-`off` mode conflicts. Pure seam so the worker gate is behavior-tested.
 */
export function runtimePluginSandboxConflict(pluginActive: boolean, sandboxMode: string): boolean {
  return pluginActive && sandboxMode !== 'off';
}

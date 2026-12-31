/**
 * Whether a Bot has a visitor policy, for code that must not import the registry
 * (the Lark transport, CoT). Leaf module: bot-registry pushes its resolver in at
 * load time, and until then every Bot reads as unrestricted.
 */

/** Spawn-time snapshot for a `botmux send` that cannot read bots.json. */
export const GUEST_TOOL_POLICY_ENV = 'BOTMUX_GUEST_TOOL_POLICY';

let resolver: ((larkAppId: string) => boolean) | undefined;

/** Returns a function that puts the previous resolver back (test isolation). */
export function setVisitorPolicyResolver(next: (larkAppId: string) => boolean): () => void {
  const previous = resolver;
  resolver = next;
  return () => { resolver = previous; };
}

export function hasVisitorPolicy(larkAppId: string | undefined): boolean {
  return !!larkAppId && resolver?.(larkAppId) === true;
}

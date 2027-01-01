import type { Session } from '../types.js';
import { botReadOnlySessionRoutingAnchor } from './bot-read-only-admission.js';
import { personalSubstituteSessionRoutingAnchor } from './personal-substitute-session-lane.js';

/** Resolve the target occupancy/lock/registration key from the source session's
 * recorded privilege lane, never from a bare visible Lark anchor. */
export function sessionRuntimeAnchorForVisibleTarget(
  source: Pick<Session, 'readOnlySessionLane' | 'personalSubstituteSessionLane'>,
  visibleAnchor: string,
): string {
  if (source.readOnlySessionLane) return botReadOnlySessionRoutingAnchor(visibleAnchor, source.readOnlySessionLane);
  if (source.personalSubstituteSessionLane) {
    return personalSubstituteSessionRoutingAnchor(visibleAnchor, source.personalSubstituteSessionLane);
  }
  return visibleAnchor;
}

/** Fork and clean recovery must carry the same recorded launch decisions.
 * Native conversation/pane IDs, routing and caller authority are not launch
 * configuration; each lifecycle entry sets those explicitly. */
export function inheritSessionLaunchConfiguration(source: Session, target: Session): void {
  if (source.modelPin) target.modelPin = structuredClone(source.modelPin);
  const fields = [
    'cliId', 'cliInstanceBinding', 'cliRuntime', 'cliPathOverride', 'cliConfigDir',
    'wrapperCli', 'cliLaunchMode', 'agentFrozen', 'cliLaunchSnapshot', 'backendType',
    'codexProfile', 'codexProfileHome', 'model', 'modelBackendVariant', 'reasoningEffort', 'serviceTier', 'quotaFallback',
    // Per-session Claude Code Advisor choice is a launch decision; fork and
    // clean failed-turn recovery must relaunch with it. The runtime report
    // `claudeAdvisorLaunch` is deliberately absent: the child reports its own
    // process after it starts.
    'claudeAdvisor',
    'sandbox', 'sandboxPaths', 'sandboxScratch', 'sandboxHidePaths',
    'bytecloudBrokerStrict', 'bytecloudBrokerColdStart',
    'sandboxReadonlyPaths', 'sandboxNetwork', 'sandboxNetworkPolicy', 'sandboxWithholdBotSecret', 'protectedResults', 'protectedResultTools', 'autoWorktreeFallbackDir',
    // Generic Bot readonly launch authority and the exact frozen tool manifest.
    'readOnlySessionLane', 'readOnlyTools', 'readOnlyExtensions', 'substituteReadOnly', 'guestGuard', 'substituteTranscriptDelivery',
    // Personal-substitute privilege slot is the routing anchor for sessions
    // whose explicit guestToolPolicy leaves readOnlySessionLane unset.
    'personalSubstituteSessionLane',
    // 个人助理模式的归属是启动决定的一部分（cwd / CLI 数据目录 / 沙盒子树都跟着它）。
    'assistantOwnerOpenId',
  ] as const satisfies readonly (keyof Session)[];
  // Never overwrite a birth-derived default with an absent source field: a
  // marker-only legacy row has no readOnlySessionLane, but its child birth
  // normalizes the lane to 'read-only', and an explicit-policy personal row
  // has a personal lane only.
  const inherited = structuredClone(
    Object.fromEntries(
      fields
        .map(key => [key, source[key]] as const)
        .filter(([, value]) => value !== undefined),
    ),
  );
  Object.assign(target, inherited);
}

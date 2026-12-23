import type { Session } from '../types.js';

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
    // 个人助理模式的归属是启动决定的一部分（cwd / CLI 数据目录 / 沙盒子树都跟着它）。
    'assistantOwnerOpenId',
  ] as const satisfies readonly (keyof Session)[];
  Object.assign(target, structuredClone(Object.fromEntries(fields.map(key => [key, source[key]]))));
}

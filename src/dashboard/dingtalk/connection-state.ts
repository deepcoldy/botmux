import type { FleetProcState } from '../../core/fleet-supervisor-policy.js';
import type { SandboxContext } from '../../cli/sandbox-host-hint.js';
import type { DingtalkRuntimeRecord } from '../../im/dingtalk/config/runtime.js';
import type { DingtalkConnectionDto, DingtalkRestartState } from '../../im/dingtalk/contract/dashboard-dto.js';

export type DingtalkEvidence = 'exact' | 'stale' | 'unverifiable';
export interface DingtalkConnectionFacts {
  id: string;
  sandbox: SandboxContext;
  desired: { status: 'ok'; value?: 'running' | 'stopped' } | { status: 'unavailable' };
  supervisor: 'live' | 'down' | 'unverifiable';
  member?: { row: FleetProcState; process: DingtalkEvidence };
  runtime: { status: 'ok'; record?: DingtalkRuntimeRecord; process: DingtalkEvidence } | { status: 'unavailable' };
  lock: DingtalkEvidence;
  settingsFingerprint: string;
}
export type DingtalkStateProjection = Pick<DingtalkConnectionDto,
  'gateway' | 'connection' | 'ownership' | 'canStart' | 'canStop' | 'canRestart' |
  'restartState' | 'desired' | 'notRunning' | 'notice' | 'lastRuntimeReason'>;

export function unknownDingtalkState(notice: DingtalkConnectionDto['notice'] = 'evidence_unavailable'): DingtalkStateProjection {
  return { gateway:'unknown',connection:'unknown',ownership:'unknown',
    canStart:false,canStop:false,canRestart:false,restartState:'unknown',notice };
}
const noActions = { canStart:false,canStop:false,canRestart:false };
function runtimeState(record: DingtalkRuntimeRecord): Pick<DingtalkStateProjection,'gateway'|'connection'> {
  switch (record.phase) {
    case 'connected': return {gateway:'running',connection:'connected'};
    case 'reconnecting': return {gateway:'running',connection:'reconnecting'};
    case 'starting': return {gateway:'starting',connection:'connecting'};
    case 'stopping': return {gateway:'stopping',connection:'disconnected'};
    default: return {gateway:'starting',connection:'unknown'};
  }
}
/** No freshness TTL: DingTalk records state transitions, not periodic heartbeats. */
export function deriveDingtalkConnectionState(f: DingtalkConnectionFacts): DingtalkStateProjection {
  if (f.sandbox.hostProcessesHidden) return unknownDingtalkState('sandbox_readonly');
  if (f.runtime.status === 'unavailable' || f.supervisor === 'unverifiable'
    || f.member?.process === 'unverifiable' || f.runtime.process === 'unverifiable') return unknownDingtalkState();
  const record = f.runtime.record;
  if (record && record.configId !== f.id) return unknownDingtalkState();
  const liveRuntime = f.runtime.process === 'exact' && record !== undefined;
  const liveMember = f.member?.process === 'exact';
  if (liveRuntime && liveMember && (record.pid !== f.member!.row.pid || record.processStart !== f.member!.row.processStart)) {
    return unknownDingtalkState();
  }
  const validConnection = liveRuntime && record.phase !== 'failed' && record.phase !== 'stopped';
  const restartState: DingtalkRestartState = validConnection && record.settingsFingerprint
    ? record.settingsFingerprint === f.settingsFingerprint ? 'none' : 'required' : 'unknown';
  const desired = f.desired.status === 'ok' ? f.desired.value : undefined;
  const diagnostic = record?.phase === 'failed' && record.reason
    && ['configuration_or_state_unavailable','runtime_failed','drain_unconfirmed','core_stop_unconfirmed'].includes(record.reason)
    ? {lastRuntimeReason:record.reason} : {};
  if (liveRuntime && !record.supervised) {
    return {...(validConnection?runtimeState(record):{gateway:'running' as const,connection:'unknown' as const}),
      ...noActions,ownership:'external',restartState,notice:'external_instance',desired,...diagnostic};
  }
  if (liveMember || liveRuntime && record.supervised) {
    return {
      ...(validConnection?runtimeState(record):{gateway:'starting' as const,connection:'unknown' as const}),
      ownership:'fleet',restartState,desired,...diagnostic,
      canStart:false,canStop:!f.sandbox.inSandbox && f.desired.status==='ok',
      canRestart:!f.sandbox.inSandbox && f.desired.status==='ok' && f.supervisor==='live',
      ...(f.sandbox.inSandbox?{notice:'sandbox_readonly' as const}
        :desired==='stopped'?{notice:'stop_pending' as const}
          :!validConnection?{notice:'no_connection_evidence' as const}:{}),
    };
  }
  if (f.sandbox.inSandbox) return {...unknownDingtalkState('sandbox_readonly'),...diagnostic};
  if (f.lock === 'unverifiable') return {...unknownDingtalkState(),...diagnostic};
  if (f.lock === 'exact') return {gateway:'running',connection:'unknown',ownership:'external',
    restartState:'unknown',...noActions,notice:'external_instance',...diagnostic};
  if (f.desired.status === 'unavailable') return {...unknownDingtalkState('desired_state_unavailable'),...diagnostic};
  const base = {gateway:'stopped' as const,connection:'disconnected' as const,restartState:'none' as const,desired,...diagnostic};
  if (desired !== 'running') return {...base,ownership:'none',canStart:true,canStop:false,canRestart:false};
  const row=f.member?.row;
  const cause = f.supervisor==='down'?'fleet_down':!row?'not_in_fleet'
    :row.status==='errored'?'errored':row.status==='launching'?'restarting'
      :row.status==='stopped'?'stopped':'exited';
  return {...base,ownership:'fleet',canStart:true,canStop:true,canRestart:f.supervisor==='live',
    notRunning:{cause,...(row?{exitCode:row.lastExitCode}:{})}};
}

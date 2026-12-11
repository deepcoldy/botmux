import { isInternalTaskId } from './internal-task-protocol.js';
/** Internal execution membership is explicitly configured, not inherited from
 * assign's owner-only pool or external consultation agents. No model is called
 * to discover or rank capabilities. Presence is host evidence, not authority. */
export interface InternalAgentProfile {
  appId: string;
  name: string;
  hostId: string;
  enabled: boolean;
  domains: string[];
  responsibilities: string;
  models: string[];
  tools: string[];
  skills: string[];
  taskTypes: string[];
  inputContract: string;
  outputContract: string;
  originalUserAuth: boolean;
  capacity?: number;
}
export interface InternalAgentRequirement {
  domains: string[];
  tools: string[];
  skills: string[];
  taskType: string;
  originalUserAuth: boolean;
}
export interface InternalTaskHostConfig { enabled: boolean; hostId: string; agents: InternalAgentProfile[] }
export function validInternalTaskHostConfig(value: unknown): value is InternalTaskHostConfig {
  return record(value) && Object.keys(value).every(k => ['enabled', 'hostId', 'agents'].includes(k))
    && typeof value.enabled === 'boolean' && isInternalTaskId(value.hostId) && Array.isArray(value.agents)
    && Object.keys(value.agents).length === value.agents.length
    && value.agents.every(validInternalAgentProfile) && new Set(value.agents.map(p => p.appId)).size === value.agents.length;
}
export interface InternalAgentPresence {
  observedAt: number;
  expiresAt: number;
  online: boolean;
  running: number;
  capacity: number;
}
export interface InternalAgentView extends InternalAgentProfile {
  deployment: 'local' | 'remote';
  canReuseOriginalUser: boolean;
  availability: 'available' | 'busy' | 'offline' | 'unknown' | 'disabled';
  load?: number;
  effectiveCapacity?: number;
  running?: number;
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 4096;
const list = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 128
  && Object.keys(value).length === value.length && value.every(text) && new Set(value).size === value.length;
const profileKeys = ['appId', 'name', 'hostId', 'enabled', 'domains', 'responsibilities', 'models', 'tools', 'skills', 'taskTypes', 'inputContract', 'outputContract', 'originalUserAuth', 'capacity'];
export function validInternalAgentProfile(value: unknown): value is InternalAgentProfile {
  return record(value) && Object.keys(value).every(key => profileKeys.includes(key))
    && isInternalTaskId(value.appId) && isInternalTaskId(value.hostId)
    && ['appId', 'name', 'hostId', 'responsibilities', 'inputContract', 'outputContract'].every(key => text(value[key]))
    && ['domains', 'models', 'tools', 'skills', 'taskTypes'].every(key => list(value[key]))
    && typeof value.enabled === 'boolean' && typeof value.originalUserAuth === 'boolean'
    && (value.capacity === undefined || (Number.isSafeInteger(value.capacity) && Number(value.capacity) >= 1));
}
export function validInternalAgentRequirement(value: unknown): value is InternalAgentRequirement {
  return record(value) && Object.keys(value).every(key => ['domains', 'tools', 'skills', 'taskType', 'originalUserAuth'].includes(key))
    && ['domains', 'tools', 'skills'].every(key => list(value[key])) && text(value.taskType) && typeof value.originalUserAuth === 'boolean';
}
export class InternalAgentRegistry {
  private readonly profiles: InternalAgentProfile[];
  private readonly availabilityListeners=new Set<()=>void>();
  onAvailabilityChange(listener:()=>void):()=>void{this.availabilityListeners.add(listener);return()=>this.availabilityListeners.delete(listener);}
  private readonly presence = new Map<string, InternalAgentPresence>();
  constructor(profiles: InternalAgentProfile[], private readonly host: {
    hostId: string;
    /** Read host-owned installed applications; a remote profile cannot assert locality. */
    isLocalApp: (appId: string) => boolean;
    now?: () => number;
  }) {
    if (!isInternalTaskId(host.hostId) || !Array.isArray(profiles) || Object.keys(profiles).length !== profiles.length || !profiles.every(validInternalAgentProfile)
      || new Set(profiles.map(p => p.appId)).size !== profiles.length) throw new Error('invalid_internal_agents');
    this.profiles = structuredClone(profiles);
  }
  get hostId():string{return this.host.hostId;}
  observe(appId: string, value: InternalAgentPresence): void {
    if (!this.profiles.some(p => p.appId === appId) || !record(value)
      || Object.keys(value).some(k => !['observedAt', 'expiresAt', 'online', 'running', 'capacity'].includes(k))
      || typeof value.online !== 'boolean' || !Number.isSafeInteger(value.observedAt) || value.observedAt < 0
      || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= value.observedAt
      || !Number.isSafeInteger(value.running) || value.running < 0 || !Number.isSafeInteger(value.capacity) || value.capacity < 1
      || value.observedAt > (this.host.now ?? Date.now)()) throw new Error('invalid_internal_presence');
    const previous = this.presence.get(appId);
    if (previous && previous.observedAt > value.observedAt) return;
    if (previous && previous.observedAt === value.observedAt && JSON.stringify(previous) !== JSON.stringify(value)) throw new Error('conflicting_internal_presence');
    this.presence.set(appId, structuredClone(value));
    if(!previous||previous.expiresAt<=(this.host.now??Date.now)()||previous.online!==value.online||previous.running!==value.running||previous.capacity!==value.capacity)for(const listener of this.availabilityListeners){try{listener();}catch{/* periodic recovery remains */}}
  }
  list(): InternalAgentView[] {
    const now = (this.host.now ?? Date.now)();
    return this.profiles.map(p => {
      const local = p.hostId === this.host.hostId && this.host.isLocalApp(p.appId);
      const presence = this.presence.get(p.appId);
      const current = presence && presence.expiresAt > now;
      return { ...structuredClone(p), deployment: local ? 'local' : 'remote', canReuseOriginalUser: local && p.originalUserAuth,
        availability: !p.enabled ? 'disabled' : !current ? 'unknown' : !presence.online ? 'offline'
          : presence.running >= Math.min(p.capacity??presence.capacity,presence.capacity) ? 'busy' : 'available',
        ...(current ? { load: presence.running / Math.min(p.capacity??presence.capacity,presence.capacity), running:presence.running, effectiveCapacity:Math.min(p.capacity??presence.capacity,presence.capacity) } : {}) };
    });
  }
  match(requirement: InternalAgentRequirement, options:{allowBusy?:boolean}={}): { eligible: InternalAgentView[]; excluded: Array<{ appId: string; reasons: string[] }> } {
    if (!validInternalAgentRequirement(requirement)) throw new Error('invalid_internal_requirement');
    const eligible: InternalAgentView[] = [], excluded: Array<{ appId: string; reasons: string[] }> = [];
    for (const agent of this.list()) {
      const reasons: string[] = [];
      if (!agent.enabled) reasons.push('disabled');
      if (agent.deployment === 'local' && !agent.canReuseOriginalUser) reasons.push('local_original_user_auth_required');
      if (requirement.originalUserAuth && !agent.canReuseOriginalUser) reasons.push('original_user_auth_unavailable');
      if (!agent.taskTypes.includes(requirement.taskType)) reasons.push('task_type_mismatch');
      for (const field of ['domains', 'tools', 'skills'] as const) if (!requirement[field].every(v => agent[field].includes(v))) reasons.push(`${field}_mismatch`);
      if (agent.availability !== 'available' && !(options.allowBusy && agent.availability === 'busy')) reasons.push(agent.availability);
      if (reasons.length) excluded.push({ appId: agent.appId, reasons }); else eligible.push(agent);
    }
    // Hard professional/environment/auth compatibility precedes load; no budget
    // policy or unrelated taskRouting switch silently changes this pool.
    eligible.sort((a, b) => Number(b.availability === 'available') - Number(a.availability === 'available')
      || (a.load ?? Infinity) - (b.load ?? Infinity) || a.appId.localeCompare(b.appId));
    return { eligible, excluded };
  }
}

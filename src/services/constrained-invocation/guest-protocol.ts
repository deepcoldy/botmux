import type { GuestAgentRequest } from '../../core/guest-governance/workflow.js';
export type Dispatch = GuestAgentRequest['call'];

export const schema = {
  type: 'object', properties: {
    answer: { type: 'string' },
    proposals: { type: 'array', items: { type: 'object', properties: {
      tool: { type: 'string' }, target: { type: 'string' }, parameters: { type: 'string', description: 'JSON object encoded as a string' },
    }, additionalProperties: false, required: ['tool', 'target', 'parameters'] } },
  }, additionalProperties: false, required: ['answer', 'proposals'],
};

export type Proposal = { tool: string; target: string; parameters: string };

export function dispatchProposal(call: Dispatch, proposal: Proposal) {
  let parameters: unknown;
  try { parameters = JSON.parse(proposal.parameters); } catch { return Promise.resolve({ decision: 'deny', reason: 'invalid_parameters' }); }
  return call({ tool: proposal.tool, target: proposal.target, parameters });
}

export const guestDynamicTool = {
  name: 'botmux_guest', description: 'Submit one scoped action to the host. Only an allow result means the operation ran.',
  inputSchema: schema.properties.proposals.items,
};

export function isolatedAppConfirmed(started: any): boolean {
  return started?.isolatedDynamicTools === true && ephemeralReadOnly(started);
}

export function ephemeralReadOnly(started: any): boolean {
  return started?.thread?.ephemeral === true
    && typeof started.thread.id === 'string' && !!started.thread.id.trim()
    && started.sandbox?.type === 'readOnly' && started.sandbox.networkAccess === false;
}

const prepared = JSON.parse(process.env.PROBE_PREPARED_WORKTREE ?? '{}');
const { rollbackCreateGroupWorktree } = await import('../../src/cli/create-group-worktree.js');
const outcome = await rollbackCreateGroupWorktree(prepared);
console.log(JSON.stringify(outcome));

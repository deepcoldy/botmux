import { runBytedcliAuditRunner } from './cli/bytedcli-audit-run.js';
process.exitCode = await runBytedcliAuditRunner(process.argv.slice(2));

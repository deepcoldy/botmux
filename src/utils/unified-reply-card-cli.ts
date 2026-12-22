/** CLI capability only; session and transport exclusions remain runtime gates. */
export function supportsUnifiedReplyCardCli(cliId: string | undefined): boolean {
  return cliId !== undefined && ['claude-code', 'codex', 'grok', 'traex', 'pi', 'kimi', 'doubao', 'remote-runner'].includes(cliId);
}

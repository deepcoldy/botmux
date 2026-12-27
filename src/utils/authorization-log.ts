/** Redact authorization URLs, credentials and state before writing diagnostics. */
export function redactAuthorizationLogDetail(detail: unknown): string {
  const text = detail instanceof Error ? detail.message : String(detail);
  return text
    .replace(/https?:\/\/[^\s"'<>\\]+/gi, '[url]')
    .replace(
      /\b(client_assertion|access_token|refresh_token|id_token|app_secret|client_secret|assertion|password|secret|token|code|state)=[^&\s"']*/gi,
      '$1=[redacted]',
    )
    .replace(/\b[0-9a-f]{64}\b/gi, '[redacted-hex]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 200);
}

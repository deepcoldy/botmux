import { CREDENTIAL_TOKEN_PATTERNS, redactJwtRuns } from './credential-shapes.js';
import { maskCredentialShapes } from './stuck-page-catalog.js';

/** Keep the command useful without persisting credentials, payloads or file contents. */
export function bytedcliAuditCommand(argv: readonly string[]): readonly string[] {
  let hideNext = false;
  let budget = 2048;
  return argv.slice(0, 256).map(arg => {
    if (hideNext) { hideNext = false; return '[REDACTED]'; }
    if (/^--[^=]*(?:token|jwt|password|secret|cookie|authorization|header|body|description|query|sql|prompt|content|attachment|file)(?:=|$)/i.test(arg) || arg === '-F') {
      const equal = arg.indexOf('=');
      hideNext = equal < 0;
      return equal < 0 ? arg : arg.slice(0, equal + 1) + '[REDACTED]';
    }
    let value = maskCredentialShapes(redactJwtRuns(arg));
    for (const pattern of CREDENTIAL_TOKEN_PATTERNS) value = value.replace(pattern, '[REDACTED]');
    value = value.replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
      .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
      .replace(/[\u0000-\u001f\u007f]/g, ' ');
    return value.slice(0, 256);
  }).slice(0, 32).filter(arg => { budget -= Buffer.byteLength(arg); return budget >= 0; });
}

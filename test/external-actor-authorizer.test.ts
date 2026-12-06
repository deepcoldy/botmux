import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCommandExternalActorAuthorizer,
  externalActorAuthorizerFor,
  parseExternalActorAuthorizationConfig,
  registerExternalActorAuthorizer,
  type ExternalActorAuthorizer,
} from '../src/services/external-actor-authorizer.js';

const dirs: string[] = [];
const unregister: Array<() => void> = [];
afterEach(() => {
  while (unregister.length) unregister.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function executable(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-authorizer-protocol-'));
  dirs.push(dir);
  const path = join(dir, 'authorizer.sh');
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

describe('external actor authorizer configuration', () => {
  it('is fully off when absent or explicitly disabled', () => {
    expect(parseExternalActorAuthorizationConfig(undefined)).toBeUndefined();
    expect(parseExternalActorAuthorizationConfig(false)).toBeUndefined();
    expect(parseExternalActorAuthorizationConfig({ enabled: false })).toBeUndefined();
    expect(externalActorAuthorizerFor('cli_app', undefined)).toBeUndefined();
  });

  it('rejects an enabled non-executable or relative command instead of failing open', () => {
    expect(() => parseExternalActorAuthorizationConfig({ enabled: true, command: 'relative-command' })).toThrow();
    expect(() => parseExternalActorAuthorizationConfig({ enabled: true, command: '/definitely/missing/authorizer' })).toThrow();
  });

  it('uses a programmatic registration only for its exact app until unregistered', () => {
    const provider: ExternalActorAuthorizer = {
      begin: async () => ({ kind: 'not_needed' }),
      check: async () => 'valid',
    };
    unregister.push(registerExternalActorAuthorizer('cli_app', provider));
    expect(externalActorAuthorizerFor('cli_app', undefined)).toBe(provider);
    expect(externalActorAuthorizerFor('cli_other', undefined)).toBeUndefined();
    unregister.pop()!();
    expect(externalActorAuthorizerFor('cli_app', undefined)).toBeUndefined();
  });
});

describe.runIf(process.platform !== 'win32')('NDJSON command authorizer', () => {
  it('passes verified actor ids and parses pending/check responses', async () => {
    const command = executable(`case " $* " in
  *" --check-only "*) printf '%s\\n' '{"schema":"botmux.external-actor-authorization.v1","status":"success"}' ;;
  *) printf '%s\\n' '{"schema":"botmux.external-actor-authorization.v1","status":"pending","verificationUrl":"https://example.com/authorize","expiresIn":60}' ;;
esac`);
    const config = parseExternalActorAuthorizationConfig({ enabled: true, command })!;
    const authorizer = createCommandExternalActorAuthorizer(config);
    const person = { larkAppId: 'cli_app', openId: 'ou_actor' };
    const begun = await authorizer.begin(person);
    expect(begun.kind).toBe('url');
    if (begun.kind === 'url') expect(begun.url).toContain('https://example.com/');
    expect(await authorizer.check(person)).toBe('valid');
  });

  it('maps missing, malformed, and unsafe link responses without exposing a URL', async () => {
    const person = { larkAppId: 'cli_app', openId: 'ou_actor' };
    const missing = executable(`printf '%s\\n' '{"schema":"botmux.external-actor-authorization.v1","status":"not_authorized"}'`);
    expect(await createCommandExternalActorAuthorizer({ command: missing }).check(person)).toBe('missing');

    const unsafe = executable(`printf '%s\\n' '{"schema":"botmux.external-actor-authorization.v1","status":"pending","verificationUrl":"file:///etc/passwd"}'`);
    expect(await createCommandExternalActorAuthorizer({ command: unsafe }).begin(person)).toEqual({ kind: 'unavailable', reason: 'unavailable' });

    const malformed = executable(`printf '%s\\n' 'not-json'`);
    expect(await createCommandExternalActorAuthorizer({ command: malformed }).check(person)).toBeUndefined();
  });

  it.runIf(process.platform === 'linux')('settles timeout before a detached descendant releases stdout', async () => {
    const markerCommand = executable('exit 0');
    const marker = `${markerCommand}.detached-exited`;
    const command = executable(`trap '' TERM
setsid sh -c 'sleep 3; printf done > "$1"' sh ${JSON.stringify(marker)} &
while :; do sleep 1; done`);
    const result = await createCommandExternalActorAuthorizer({ command, checkTimeoutMs: 100 })
      .check({ larkAppId: 'cli_app', openId: 'ou_actor' });
    expect(result).toBeUndefined();
    // The old close-wait resolves only after the detached descendant writes
    // this marker and exits. A bounded timeout must settle long before it.
    expect(existsSync(marker)).toBe(false);
  });
});

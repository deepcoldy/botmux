import { describe, expect, it } from 'vitest';
import { larkScopeSatisfies } from '../src/utils/lark-scope-match.js';

describe('larkScopeSatisfies', () => {
  it('matches identical scope names', () => {
    expect(larkScopeSatisfies('im:chat:read', 'im:chat:read')).toBe(true);
  });

  it('accepts the proven legacy broad im:chat grant for granular im:chat:read', () => {
    expect(larkScopeSatisfies('im:chat:read', 'im:chat')).toBe(true);
  });

  it('never lets a narrow grant satisfy a broad requirement', () => {
    expect(larkScopeSatisfies('im:chat', 'im:chat:read')).toBe(false);
  });

  it('does not turn the alias into a general prefix rule', () => {
    // A broad im:chat grant is only proven for im:chat:read; it must not be
    // assumed to cover newer write/member granular scopes.
    expect(larkScopeSatisfies('im:chat:create', 'im:chat')).toBe(false);
    expect(larkScopeSatisfies('im:chat.members:read', 'im:chat')).toBe(false);
    expect(larkScopeSatisfies('im:chat.members:write_only', 'im:chat')).toBe(false);
    expect(larkScopeSatisfies('im:message:readonly', 'im:message')).toBe(false);
  });

  it('is directional for unrelated names', () => {
    expect(larkScopeSatisfies('im:message:readonly', 'im:chat')).toBe(false);
    expect(larkScopeSatisfies('docx:document:read', 'docx:document')).toBe(false);
  });

  it('treats inherited object property names as plain unknown granted keys without throwing', () => {
    // Granted names come from token scope strings / upstream rows; a corrupt or
    // adversarial value must not read Object.prototype members.
    for (const inherited of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      expect(() => larkScopeSatisfies('im:chat:read', inherited)).not.toThrow();
      expect(larkScopeSatisfies('im:chat:read', inherited)).toBe(false);
      expect(larkScopeSatisfies(inherited, 'im:chat')).toBe(false);
    }
  });
});

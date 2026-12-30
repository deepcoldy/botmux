import React, { useState } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PersonalSubstituteSenderIdentities,
  type PersonalSubstituteSenderIdentitiesProps,
} from '../src/dashboard/web/personal-substitute-sender-identities.js';
import { SENDER_IDENTITY_CONTACT_SCOPE } from '../src/dashboard/web/personal-substitute-sender-identity-api.js';
import { ui } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const activeRenderers: TestRenderer.ReactTestRenderer[] = [];
const TEST_ID = 'personal-substitute-trustedSenderOpenIds';

const messages: Record<string, string> = {
  'settings.personalSubstituteSenderInputPlaceholder': 'Email, mobile, name keyword, or ou_ Open ID',
  'settings.personalSubstituteSenderAdd': 'Add sender',
  'settings.personalSubstituteSenderResolving': 'Resolving…',
  'settings.personalSubstituteSenderRemove': 'Remove {identity}',
  'settings.personalSubstituteSenderDuplicate': '{openId} is already in the list',
  'settings.personalSubstituteSenderTargetRequired': 'Select a target Bot first',
  'settings.personalSubstituteSenderResolveAmbiguous': 'More than one person matches; use exact email, mobile, or ou_ Open ID',
  'settings.personalSubstituteSenderProfileFailed': 'Profile lookup failed; this Open ID is retained.',
  'settings.personalSubstituteSenderPermissionHelp': 'If contact permission is missing, grant contact:user.id:readonly to the selected Bot, publish it, and retry; or paste the app-scoped ou_ Open ID directly. Existing IDs and this input are preserved.',
  'settings.personalSubstituteResolveCrossApp': 'This Open ID belongs to another app',
  'settings.personalSubstituteResolveNotVisible': 'This user is outside contact visibility',
  'settings.personalSubstituteResolveFailed': 'Identity resolution failed; retry',
  'settings.personalSubstituteResolveUnresolvable': 'No matching identity',
};

beforeEach(() => {
  vi.spyOn(ui, 't').mockImplementation((key, params) => {
    const template = messages[key] ?? key;
    return template.replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? `{${name}}`));
  });
});

afterEach(async () => {
  for (const renderer of activeRenderers.splice(0)) await act(async () => renderer.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Target = Record<string, string>;
type RequestEntry = { url: string; target: Target };
type ResolveHandler = (target: Target) => Response | Promise<Response>;

function resolved(resolution: Record<string, unknown>): Response {
  return Response.json({ ok: true, resolution });
}

function textContent(node: TestRenderer.ReactTestInstance): string {
  return node.children.map(child => typeof child === 'string' ? child : textContent(child)).join('');
}

function ControlledField(props: Omit<PersonalSubstituteSenderIdentitiesProps, 'values' | 'onChange'> & {
  initialValues: string[];
  onChange(values: string[]): void;
}): React.JSX.Element {
  const { initialValues, onChange, ...fieldProps } = props;
  const [values, setValues] = useState(initialValues);
  return React.createElement(PersonalSubstituteSenderIdentities, {
    ...fieldProps,
    values,
    onChange: next => {
      onChange(next);
      setValues(next);
    },
  });
}

async function mountField(options: {
  initialValues?: string[];
  resolve?: ResolveHandler;
  targetBotAppId?: string | null;
  disabled?: boolean;
} = {}) {
  const requests: RequestEntry[] = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = JSON.parse(String(init?.body)).target as Target;
    requests.push({ url: String(input), target });
    return options.resolve?.(target) ?? resolved({ ok: false, reason: 'unresolvable' });
  });
  vi.stubGlobal('fetch', fetcher);
  const onChange = vi.fn();
  const fieldProps = {
    targetBotAppId: options.targetBotAppId === undefined ? 'cli_target' : options.targetBotAppId,
    disabled: options.disabled,
    field: 'trustedSenderOpenIds' as const,
    label: 'Trusted senders',
    help: 'People in this list can use the substitute.',
    initialValues: options.initialValues ?? [],
    onChange,
  };
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(ControlledField, fieldProps));
  });
  activeRenderers.push(renderer);
  const updateTarget = async (targetBotAppId: string | null) => {
    await act(async () => renderer.update(React.createElement(ControlledField, { ...fieldProps, targetBotAppId })));
  };
  return { renderer, requests, fetcher, onChange, updateTarget };
}

async function setInput(renderer: TestRenderer.ReactTestRenderer, value: string): Promise<void> {
  await act(async () => {
    renderer.root.findByProps({ 'data-testid': `${TEST_ID}-input` }).props.onChange({ currentTarget: { value } });
  });
}

async function clickAdd(renderer: TestRenderer.ReactTestRenderer): Promise<void> {
  await act(async () => {
    renderer.root.findByProps({ 'data-testid': `${TEST_ID}-add` }).props.onClick();
  });
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('PersonalSubstituteSenderIdentities', () => {
  it('reverse-resolves persisted OU chips and dedupes display and requests without rewriting values', async () => {
    const { renderer, requests, onChange } = await mountField({
      initialValues: ['ou_existing', 'ou_existing'],
      resolve: () => resolved({
        input: 'ou_existing', ok: true, openId: 'ou_existing', name: 'Alice Existing',
        email: 'alice@example.com', avatarUrl: 'https://example.com/alice.png',
      }),
    });

    const chips = renderer.root.findAllByProps({ 'data-open-id': 'ou_existing' });
    expect(chips).toHaveLength(1);
    expect(chips[0]!.props['data-profile-state']).toBe('resolved');
    expect(textContent(chips[0]!)).toContain('Alice Existing');
    expect(textContent(chips[0]!)).toContain('alice@example.com');
    expect(textContent(chips[0]!)).toContain('ou_existing');
    expect(renderer.root.findByProps({ 'data-testid': `${TEST_ID}-chip-ou_existing-avatar` }).props.src)
      .toBe('https://example.com/alice.png');
    expect(requests).toEqual([{
      url: '/api/bots/cli_target/substitute-targets/resolve', target: { openId: 'ou_existing' },
    }]);
    expect(onChange).not.toHaveBeenCalled();

    await act(async () => {
      renderer.root.findByProps({ 'data-testid': `${TEST_ID}-chip-ou_existing-remove` }).props.onClick();
    });
    expect(onChange).toHaveBeenCalledExactlyOnceWith([]);
  });

  it('resolves an exact email through the selected Bot and adds one readable chip', async () => {
    const { renderer, requests, onChange } = await mountField({
      initialValues: ['ou_existing'],
      resolve: target => target.openId
        ? resolved({ ok: true, openId: target.openId, name: 'Existing' })
        : resolved({
            input: target.email, ok: true, openId: 'ou_new', name: 'New Person', avatarUrl: 'https://example.com/new.png',
          }),
    });
    await setInput(renderer, 'new@example.com');
    await clickAdd(renderer);

    expect(requests.map(request => request.target)).toEqual([
      { openId: 'ou_existing' }, { email: 'new@example.com' },
    ]);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(['ou_existing', 'ou_new']);
    expect(renderer.root.findByProps({ 'data-testid': `${TEST_ID}-input` }).props.value).toBe('');
    const chip = renderer.root.findByProps({ 'data-open-id': 'ou_new' });
    expect(textContent(chip)).toContain('New Person');
    // The API module derives this verified display field from an exact query
    // when the current daemon does not echo profile.email.
    expect(textContent(chip)).toContain('new@example.com');
    expect(renderer.root.findAllByProps({ 'data-open-id': 'ou_new' })).toHaveLength(1);
  });

  it('uses the daemon mobile classification path without normalizing away the exact user input', async () => {
    const { renderer, requests, onChange } = await mountField({
      resolve: () => resolved({ ok: true, openId: 'ou_mobile', name: 'Mobile Person' }),
    });
    await setInput(renderer, '+86 130-1111-2222');
    await clickAdd(renderer);

    expect(requests).toEqual([{
      url: '/api/bots/cli_target/substitute-targets/resolve',
      target: { email: '+86 130-1111-2222' },
    }]);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(['ou_mobile']);
    expect(textContent(renderer.root.findByProps({ 'data-open-id': 'ou_mobile' }))).toContain('+86 130-1111-2222');
  });

  it('submits a name-only keyword and accepts one unambiguous resolved identity', async () => {
    const { renderer, requests, onChange } = await mountField({
      resolve: () => resolved({ input: 'Alice', ok: true, openId: 'ou_alice', name: 'Alice Example' }),
    });
    await setInput(renderer, 'Alice');
    await clickAdd(renderer);

    expect(requests.map(request => request.target)).toEqual([{ name: 'Alice' }]);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(['ou_alice']);
    expect(textContent(renderer.root.findByProps({ 'data-open-id': 'ou_alice' }))).toContain('Alice Example');
  });

  it('rejects an ambiguous name without selecting a person or erasing the keyword', async () => {
    const { renderer, onChange } = await mountField({
      resolve: () => resolved({ input: 'Alice', ok: false, reason: 'ambiguous' }),
    });
    await setInput(renderer, 'Alice');
    await clickAdd(renderer);

    expect(onChange).not.toHaveBeenCalled();
    expect(renderer.root.findAllByProps({ 'data-testid': `${TEST_ID}-chips` })).toHaveLength(0);
    expect(renderer.root.findByProps({ 'data-testid': `${TEST_ID}-input` }).props.value).toBe('Alice');
    expect(textContent(renderer.root.findByProps({ 'data-testid': `${TEST_ID}-notice` }))).toContain('More than one person');
  });

  it('adds a literal OU without waiting for profile permission and retains it when lookup fails', async () => {
    const { renderer, onChange } = await mountField({
      resolve: () => resolved({
        input: 'ou_manual', ok: false, reason: 'resolve_failed', code: 99991672,
        missingScopes: [SENDER_IDENTITY_CONTACT_SCOPE],
      }),
    });
    await setInput(renderer, 'ou_manual');
    await clickAdd(renderer);

    expect(onChange).toHaveBeenCalledExactlyOnceWith(['ou_manual']);
    const chip = renderer.root.findByProps({ 'data-open-id': 'ou_manual' });
    expect(chip.props['data-profile-state']).toBe('failed');
    expect(textContent(chip)).toContain('ou_manual');
    expect(textContent(chip)).toContain('Open ID is retained');
    expect(textContent(chip)).toContain(SENDER_IDENTITY_CONTACT_SCOPE);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('shows actionable scope guidance on legacy resolve_failed and preserves input and persisted IDs', async () => {
    const { renderer, onChange } = await mountField({
      initialValues: ['ou_keep'],
      resolve: target => target.openId
        ? resolved({ ok: true, openId: 'ou_keep', name: 'Keep Me' })
        : resolved({ input: target.email, ok: false, reason: 'resolve_failed' }),
    });
    await setInput(renderer, 'permission@example.com');
    await clickAdd(renderer);

    expect(onChange).not.toHaveBeenCalled();
    expect(renderer.root.findByProps({ 'data-testid': `${TEST_ID}-input` }).props.value).toBe('permission@example.com');
    expect(renderer.root.findAllByProps({ 'data-open-id': 'ou_keep' })).toHaveLength(1);
    const permission = renderer.root.findByProps({ 'data-testid': `${TEST_ID}-permission` });
    expect(textContent(permission)).toContain(SENDER_IDENTITY_CONTACT_SCOPE);
    expect(textContent(permission)).toContain('ou_');
    expect(textContent(permission)).toContain('preserved');
  });

  it('does not append a duplicate resolved person or erase the duplicate query', async () => {
    const { renderer, onChange } = await mountField({
      initialValues: ['ou_same'],
      resolve: target => target.openId
        ? resolved({ ok: true, openId: 'ou_same', name: 'Same Person' })
        : resolved({ ok: true, openId: 'ou_same', name: 'Same Person' }),
    });
    await setInput(renderer, 'same@example.com');
    await clickAdd(renderer);

    expect(onChange).not.toHaveBeenCalled();
    expect(renderer.root.findAllByProps({ 'data-open-id': 'ou_same' })).toHaveLength(1);
    expect(renderer.root.findByProps({ 'data-testid': `${TEST_ID}-input` }).props.value).toBe('same@example.com');
    expect(textContent(renderer.root.findByProps({ 'data-testid': `${TEST_ID}-notice` }))).toContain('already in the list');
  });

  it('ignores a late result from the old target Bot without clearing the query', async () => {
    const pending = deferred<Response>();
    const { renderer, onChange, updateTarget } = await mountField({
      resolve: target => target.name === 'Late Person' ? pending.promise : resolved({ ok: false, reason: 'unresolvable' }),
    });
    await setInput(renderer, 'Late Person');
    await clickAdd(renderer);
    await updateTarget('cli_other');
    pending.resolve(resolved({ ok: true, openId: 'ou_old_app', name: 'Late Person' }));
    await act(async () => { await pending.promise; });

    expect(onChange).not.toHaveBeenCalled();
    expect(renderer.root.findAllByProps({ 'data-open-id': 'ou_old_app' })).toHaveLength(0);
    expect(renderer.root.findByProps({ 'data-testid': `${TEST_ID}-input` }).props.value).toBe('Late Person');
    expect(renderer.root.findByProps({ 'data-testid': `${TEST_ID}-add` }).props.disabled).toBe(false);
  });
});

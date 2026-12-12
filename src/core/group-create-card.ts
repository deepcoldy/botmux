/**
 * Interactive `/g` form card (`--card` or `groupCreation.card: true` on bare `/g`)
 * plus unified result/error cards shared by all `/g` creation paths.
 *
 * The card value only carries an opaque form id; who may submit, which bots get
 * invited, and every other `/g` decision stay in daemon memory, so a forwarded
 * or copied card cannot widen anything. A daemon restart drops open forms —
 * the user simply sends `/g` again.
 *
 * Lark silently drops `select_static` inside a v1 `form` and a v1 form card
 * cannot be patched in place, so the directory dropdown sits outside the form
 * and only records the choice (toast), while the form submits an optional name,
 * an optional typed directory that overrides the dropdown, and an optional git
 * branch (creates a linked worktree).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { t, type Locale } from '../i18n/index.js';
import { repoPickerScanOptions } from '../global-config.js';
import { cardHeaderTemplateFirst, larkMdDiv, urlButton, wideCard } from '../im/lark/card-primitives.js';
import type { ChatMode } from '../services/groups-store.js';
import type { GroupCreationArgs } from '../services/group-creation-options.js';
import { scanMultipleProjects } from '../services/project-scanner.js';
import { getProjectScanDirsForBot } from './session-manager.js';
import { effectiveDefaultWorkingDir, getBot } from '../bot-registry.js';
import { expandHome } from './working-dir.js';

export const GROUP_CREATE_DIR_ACTION = 'group_create_dir';
export const GROUP_CREATE_MODE_ACTION = 'group_create_mode';
export const GROUP_CREATE_SUBMIT_ACTION = 'group_create_submit';

const FORM_TTL_MS = 30 * 60_000;
const MAX_DIR_OPTIONS = 50;

export interface GroupCreateForm {
  id: string;
  creatorAppId: string;
  senderOpenId: string;
  larkAppIdsForGroup: string[];
  groupArgs: GroupCreationArgs;
  appIdToName: Record<string, string>;
  /** Where `/g` was sent; the result card replies here (the form card itself is withdrawn). */
  rootId: string;
  /** Chat where `/g` was sent; the submit callback re-runs the live `/g` permission check against it. */
  sourceChatId: string;
  sourceChatType: 'p2p' | 'group';
  /**
   * The exact command token that opened the card (`/g` or `/group`). The
   * callback's permission check must use it verbatim: a bot may allow only one
   * spelling via `canTalkDaemonCommands`, and normalizing to the other would
   * wrongly reject a legitimate talk-level user.
   */
  sourceCommand: string;
  selectedDir?: string;
  chatMode?: ChatMode;
  expiresAt: number;
}

export type GroupReceiptScrubber = (text: string, ...literalPaths: Array<string | undefined>) => string;
export type GroupReceiptHint = string | ((scrub: GroupReceiptScrubber) => string);

export function renderGroupReceiptHints(hints: readonly GroupReceiptHint[], scrub: GroupReceiptScrubber): string[] {
  return hints.map(hint => typeof hint === 'string' ? hint : hint(scrub));
}

export type GroupCreateCardResult = (
  | {
      ok: true;
      name: string;
      link: string;
      workingDir?: string;
      branch?: string;
      started?: boolean;
      reservationFailedReason?: string;
      hints: GroupReceiptHint[];
    }
  | { ok: false; error: string }
) & { errorPaths?: Array<string | undefined> };

const forms = new Map<string, GroupCreateForm>();

function sweep(now: number): void {
  for (const [id, form] of forms) if (form.expiresAt <= now) forms.delete(id);
}

export function openGroupCreateForm(
  input: Omit<GroupCreateForm, 'id' | 'expiresAt'>,
  now = Date.now(),
): GroupCreateForm {
  sweep(now);
  const form: GroupCreateForm = { ...input, id: randomBytes(16).toString('hex'), expiresAt: now + FORM_TTL_MS };
  forms.set(form.id, form);
  return form;
}

/** The open form for this id, only for the user who opened it. */
export function getGroupCreateForm(
  id: unknown,
  operatorOpenId: string | undefined,
  now = Date.now(),
): { ok: true; form: GroupCreateForm } | { ok: false; reason: 'expired' | 'not_owner' } {
  sweep(now);
  const form = typeof id === 'string' ? forms.get(id) : undefined;
  if (!form) return { ok: false, reason: 'expired' };
  if (!operatorOpenId || operatorOpenId !== form.senderOpenId) return { ok: false, reason: 'not_owner' };
  return { ok: true, form };
}

export function selectGroupCreateDir(form: GroupCreateForm, dir: string): void {
  forms.set(form.id, { ...form, selectedDir: dir });
}

export function selectGroupCreateMode(form: GroupCreateForm, chatMode: ChatMode): void {
  forms.set(form.id, { ...form, chatMode });
}

/**
 * Atomically claim a form BEFORE any async validation. Two concurrent submits
 * carry different event ids, so the event-dispatcher in-flight dedupe cannot
 * catch them; both can otherwise pass {@link getGroupCreateForm} while waiting
 * on the branch-validation await and each reach `createSlashGroup`. `Map.delete`
 * is synchronous, so exactly one caller gets `true` and owns the single group
 * creation. A claimant whose validation fails must call
 * {@link releaseGroupCreateForm} so the user can correct and resubmit.
 */
export function claimGroupCreateForm(form: GroupCreateForm): boolean {
  return forms.delete(form.id);
}

/** Restore a claimed form after a failed pre-create validation; never clobber a re-opened one. */
export function releaseGroupCreateForm(form: GroupCreateForm, now = Date.now()): void {
  if (form.expiresAt <= now) return;
  if (!forms.has(form.id)) forms.set(form.id, form);
}

/** Test-only cleanup to isolate in-memory form state across cases. */
export function resetGroupCreateForms(): void {
  forms.clear();
}

/**
 * Bot default first, then the scan roots and the git repos found under them
 * (same scan as the repo picker). A failed scan only drops the dropdown — the
 * typed-path input still works.
 */
export function groupCreateDirOptions(larkAppId: string): string[] {
  const out = new Set<string>();
  try {
    const raw = effectiveDefaultWorkingDir(getBot(larkAppId).config);
    const botDefault = raw ? expandHome(raw) : undefined;
    if (botDefault && statSync(botDefault).isDirectory()) out.add(botDefault);
    const roots = getProjectScanDirsForBot(larkAppId).filter(dir => existsSync(dir));
    for (const root of roots) out.add(root);
    if (roots.length > 0) {
      for (const project of scanMultipleProjects(roots, 3, repoPickerScanOptions())) {
        if (project.type === 'repo') out.add(project.path);
      }
    }
  } catch { /* keep whatever was collected */ }
  return [...out].slice(0, MAX_DIR_OPTIONS);
}

/**
 * Shorten directory paths to their last 2 segments for Lark's `select_static`
 * dropdown (which truncates long labels on the right). Colliding labels expand
 * upward by one segment at a time until distinct.
 */
export function formatGroupCreateDirLabels(dirs: readonly string[]): string[] {
  const partsList = dirs.map(dir => dir.split(/[/\\]+/).filter(Boolean));
  const depths = partsList.map(parts => Math.min(2, parts.length));
  const render = (i: number): string => {
    const parts = partsList[i]!;
    const depth = depths[i]!;
    return depth >= parts.length ? dirs[i]! : parts.slice(-depth).join('/');
  };

  let labels = dirs.map((_, i) => render(i));
  for (;;) {
    const counts = new Map<string, number>();
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
    let expanded = false;
    for (let i = 0; i < dirs.length; i++) {
      if ((counts.get(labels[i]!) ?? 0) > 1 && depths[i]! < partsList[i]!.length) {
        depths[i]!++;
        expanded = true;
      }
    }
    if (!expanded) break;
    labels = dirs.map((_, i) => render(i));
  }
  return labels;
}

export function buildGroupCreateCard(
  form: GroupCreateForm,
  dirOptions: readonly string[],
  locale?: Locale,
  scrub: GroupReceiptScrubber = text => text,
): string {
  const elements: unknown[] = [larkMdDiv(t('card.group_create.intro', undefined, locale))];
  const prefilledDir = form.selectedDir;
  const dirInDropdown = !!prefilledDir && dirOptions.includes(prefilledDir);
  // The scrubber is identity for the switch-off / allowed-audience case. Probe
  // with a known host path to learn whether this audience must hide paths: the
  // same decision then governs labels, the input default and initial_option.
  const probeDir = prefilledDir ?? dirOptions[0];
  const redacting = !!probeDir && scrub(probeDir, probeDir) !== probeDir;
  const internalLabel = t('card.local_address.internal_file', undefined, locale);
  const prefilledDisplay = prefilledDir && redacting ? scrub(prefilledDir, prefilledDir) : prefilledDir;
  if (prefilledDisplay && redacting) {
    // The raw value stays in daemon form state; this read-only line tells the
    // operator a directory is preselected without rendering its path.
    elements.push(larkMdDiv(t('card.group_create.done_dir', { dir: prefilledDisplay }, locale)));
  }
  if (dirOptions.length > 0) {
    const rawLabels = formatGroupCreateDirLabels(dirOptions);
    // Shortened last-two-segment labels still reveal the sensitive tail, so a
    // redacted audience gets the generic label; the raw dir survives only in the
    // opaque option `value` used by the callback.
    const labels = redacting ? dirOptions.map(() => internalLabel) : rawLabels;
    elements.push({
      tag: 'action',
      actions: [{
        tag: 'select_static',
        width: 'fill',
        placeholder: { tag: 'plain_text', content: t('card.group_create.dir_select', undefined, locale) },
        // `initial_option` is a value reference, not rendered text; it is omitted
        // for redacted audiences so no raw path sits outside the opaque value key.
        ...(dirInDropdown && !redacting ? { initial_option: prefilledDir } : {}),
        options: dirOptions.map((dir, i) => ({ text: { tag: 'plain_text', content: labels[i]! }, value: dir })),
        value: { action: GROUP_CREATE_DIR_ACTION, form: form.id },
      }],
    });
  }
  const prefilledName = form.groupArgs.name.trim();
  const prefilledBranch = form.groupArgs.branch?.trim();
  const chatModes = ['group', 'topic'] as const;
  elements.push({
    tag: 'action',
    actions: [{
      tag: 'select_static',
      placeholder: { tag: 'plain_text', content: t('card.group_create.mode_select', undefined, locale) },
      initial_option: form.chatMode ?? 'group',
      options: chatModes.map(mode => ({
        text: { tag: 'plain_text', content: t(`card.group_create.mode_${mode}`, undefined, locale) },
        value: mode,
      })),
      value: { action: GROUP_CREATE_MODE_ACTION, form: form.id },
    }],
  });
  elements.push({
    tag: 'form',
    name: 'group_create_form',
    elements: [
      {
        tag: 'input',
        name: 'group_name',
        placeholder: { tag: 'plain_text', content: t('card.group_create.name_placeholder', undefined, locale) },
        ...(prefilledName ? { default_value: prefilledName } : {}),
      },
      {
        tag: 'input',
        name: 'group_dir',
        placeholder: { tag: 'plain_text', content: t('card.group_create.dir_placeholder', undefined, locale) },
        // Never put the raw path in a visible/default value for a redacted
        // audience: a submitted default would also overwrite the server-side
        // selectedDir. An empty input makes the submit use form.selectedDir.
        ...(prefilledDir && !dirInDropdown && !redacting ? { default_value: prefilledDir } : {}),
      },
      {
        tag: 'input',
        name: 'group_branch',
        placeholder: { tag: 'plain_text', content: t('card.group_create.branch_placeholder', undefined, locale) },
        ...(prefilledBranch ? { default_value: prefilledBranch } : {}),
      },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: t('card.group_create.submit', undefined, locale) },
        type: 'primary',
        name: 'group_create_submit',
        action_type: 'form_submit',
        value: { action: GROUP_CREATE_SUBMIT_ACTION, form: form.id },
      },
    ],
  });
  return JSON.stringify(wideCard({
    header: cardHeaderTemplateFirst('blue', t('card.group_create.title', undefined, locale)),
    elements,
  }));
}

/** Result card shared by the `/g` command path and the submitted form card. */
export function buildGroupCreatedCard(
  result: GroupCreateCardResult,
  locale?: Locale,
  scrub: GroupReceiptScrubber = text => text,
): string {
  if (!result.ok) {
    return JSON.stringify(wideCard({
      header: cardHeaderTemplateFirst('red', t('card.group_create.failed_title', undefined, locale)),
      elements: [larkMdDiv(t('cmd.group.failed', { error: scrub(result.error, ...result.errorPaths ?? []) }, locale))],
    }));
  }
  if (result.reservationFailedReason) {
    return JSON.stringify(wideCard({
      header: cardHeaderTemplateFirst('orange', t('card.group_create.done_title', { name: result.name }, locale)),
      elements: [
        larkMdDiv(t('cmd.group.reservation_failed', {
          name: result.name,
          reason: scrub(result.reservationFailedReason, result.workingDir, ...result.errorPaths ?? []),
          link: result.link,
        }, locale)),
        {
          tag: 'action',
          actions: [urlButton(t('card.group_create.open_chat', undefined, locale), 'primary', {
            url: result.link, pc_url: result.link, android_url: result.link, ios_url: result.link,
          })],
        },
      ],
    }));
  }
  const lines = [
    ...(!result.started ? [t('card.group_create.done_intro', undefined, locale)] : []),
    ...(result.workingDir
      ? [t('card.group_create.done_dir', { dir: scrub(result.workingDir, result.workingDir) }, locale)]
      : []),
    ...(result.branch ? [t('card.group_create.done_branch', { branch: result.branch }, locale)] : []),
    ...renderGroupReceiptHints(result.hints, scrub),
  ];
  return JSON.stringify(wideCard({
    header: cardHeaderTemplateFirst(
      'green',
      t(result.started ? 'card.group_create.started_title' : 'card.group_create.done_title', { name: result.name }, locale),
    ),
    elements: [
      ...(lines.length > 0 ? [larkMdDiv(lines.join('\n'))] : []),
      {
        tag: 'action',
        actions: [urlButton(t('card.group_create.open_chat', undefined, locale), 'primary', {
          url: result.link, pc_url: result.link, android_url: result.link, ios_url: result.link,
        })],
      },
    ],
  }));
}

/** `/g` could not start (bad options, unresolved bots, invalid directory…): same card family as the result. */
export function buildGroupErrorCard(message: string, locale?: Locale): string {
  return JSON.stringify(wideCard({
    header: cardHeaderTemplateFirst('red', t('card.group_create.error_title', undefined, locale)),
    elements: [larkMdDiv(message)],
  }));
}

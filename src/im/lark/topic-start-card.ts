import { existsSync } from 'node:fs';
import { getBot } from '../../bot-registry.js';
import { botAcceptsLaunchModel } from '../../core/launch-model-capability.js';
import { modelPinMatchesCli } from '../../core/model-pin.js';
import { limitModelOptions } from '../../core/model-value-pattern.js';
import { plannedOpeningBackendType } from '../../core/opening-backend.js';
import { persistPendingRepoCardMessageId } from '../../core/pending-repo-journal.js';
import { recentRepoChoices } from '../../core/recent-repo-choices.js';
import { announcePendingRepoSession } from '../../core/session-activity.js';
import { getProjectScanDirs, getSessionWorkingDir } from '../../core/session-manager.js';
import { activeSessionKey, sessionAnchorId, type DaemonSession } from '../../core/types.js';
import { validateWorkingDir } from '../../core/working-dir.js';
import { repoPickerScanOptions } from '../../global-config.js';
import { localeForBot, t, type Locale } from '../../i18n/index.js';
import { scanMultipleProjects, type ProjectInfo } from '../../services/project-scanner.js';
import { logger } from '../../utils/logger.js';
import { REPO_SELECT_CARD_MAX_BYTES } from './card-limits.js';
import { cardHeader, plainText } from './card-primitives.js';
import { deleteMessage } from './client.js';
import { sanitizeCardModelLabel, sessionModelPickerData, truncateUtf8Bytes } from './session-model-picker.js';

export const TOPIC_START_ACTION = 'topic_start_submit';
export const TOPIC_START_DEFAULT = '__default__';

type TopicStartModelSession = Pick<DaemonSession, 'larkAppId' | 'initConfig'> & {
  session: Pick<DaemonSession['session'], 'cliId' | 'cliLaunchSnapshot' | 'backendType' | 'dispatchLaunchSpec'>;
};

export function topicStartModelTarget(ds: TopicStartModelSession) {
  const bot = getBot(ds.larkAppId).config;
  const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? bot.cliId;
  return { cliId, backendType: plannedOpeningBackendType(ds, cliId, bot) };
}

export function topicStartCanChooseModel(ds: TopicStartModelSession): boolean {
  const bot = getBot(ds.larkAppId).config;
  const target = topicStartModelTarget(ds);
  return !ds.session.dispatchLaunchSpec && modelPinMatchesCli({ ...ds.session, cliId: target.cliId }, bot)
    && botAcceptsLaunchModel(target);
}

/** A native opening `/model` is already an explicit model choice. The startup
 * form must not pin a second value that the preserved raw command then undoes. */
export function topicStartRawInputSelectsModel(rawInput: string | undefined): boolean {
  return /^\/model(?:\s|$)/i.test(rawInput?.trim() ?? '');
}

export function topicStartInheritedModelLabel(pinnedModel: string | undefined, loc: Locale): string {
  return pinnedModel
    ? t('card.topic_start.pinned_model', { model: pinnedModel }, loc)
    : t('card.topic_start.default_model', undefined, loc);
}

export function buildTopicStartCard(options: {
  rootId: string;
  sessionId: string;
  projects: readonly ProjectInfo[];
  defaultDir?: string;
  selectedPath?: string;
  models?: readonly string[];
  modelLabels?: Readonly<Record<string, string>>;
  pinnedModel?: string;
  rawModelCommand?: boolean;
  locale: Locale;
}): { json: string; repoChoices: ProjectInfo[] } {
  const { projects, defaultDir, selectedPath, locale: loc } = options;
  const selectableProjects = projects.filter(p => Buffer.byteLength(p.path) <= 512);
  const repoOptions = (items: readonly ProjectInfo[]) => items
    .map(p => ({ text: plainText(truncateUtf8Bytes(`${p.name} (${p.branch})`, 100)), value: p.path }));
  const defaultDirectory = defaultDir
    ? { text: plainText(t('card.topic_start.default_dir', { path: truncateUtf8Bytes(defaultDir, 100) }, loc)), value: TOPIC_START_DEFAULT }
    : undefined;
  const allModels = options.rawModelCommand ? [] : limitModelOptions(options.models ?? [], options.pinnedModel, true);
  const modelLabel = options.rawModelCommand
    ? t('card.topic_start.raw_model', undefined, loc)
    : topicStartInheritedModelLabel(options.pinnedModel, loc);
  const submit = (worktree: boolean) => ({
    tag: 'button',
    name: worktree ? 'topic_start_worktree' : TOPIC_START_ACTION,
    type: worktree ? 'default' : 'primary',
    text: plainText(t(worktree ? 'card.topic_start.create_worktree' : 'card.topic_start.confirm', undefined, loc)),
    action_type: 'form_submit',
    value: {
      action: TOPIC_START_ACTION, root_id: options.rootId, session_id: options.sessionId,
      ...(worktree ? { worktree: 'true' } : {}),
    },
  });
  const worktreeProjects = selectableProjects.filter(p => p.type === 'repo');
  let repoLimit = defaultDirectory ? 49 : 50;
  let worktreeLimit = 50;
  let modelLimit = allModels.length;
  const render = () => {
    const repoChoices = selectableProjects.slice(0, repoLimit);
    const repositoryOptions = repoOptions(repoChoices);
    const directories = defaultDirectory ? [defaultDirectory, ...repositoryOptions] : repositoryOptions;
    const worktrees = repoOptions(worktreeProjects.slice(0, worktreeLimit));
    const models = allModels.slice(0, modelLimit);
    const select = (name: string, label: string, values: typeof directories, initial?: string) => ({
      tag: 'select_static', name, width: 'fill', placeholder: plainText(label), options: values,
      ...(initial ? { initial_option: initial } : {}),
    });
    const manualPath = selectedPath && !directories.some(option => option.value === selectedPath) ? selectedPath : undefined;
    const elements = [
      ...(repositoryOptions.length ? [select('topic_start_repo', t('card.topic_start.choose_repo', undefined, loc), directories,
        selectedPath && !manualPath ? selectedPath : defaultDirectory?.value)]
        : defaultDirectory ? [{ tag: 'div', text: defaultDirectory.text }] : []),
      {
        tag: 'input', name: 'topic_start_path', width: 'fill',
        placeholder: plainText(t('card.topic_start.manual_path', undefined, loc)),
        ...(manualPath ? { default_value: manualPath } : {}),
      },
      ...(models.length ? [select('topic_start_model', t('card.topic_start.choose_model', undefined, loc), [
        { text: plainText(modelLabel), value: TOPIC_START_DEFAULT },
        ...models.map(model => ({
          text: plainText(truncateUtf8Bytes(sanitizeCardModelLabel(options.modelLabels?.[model]) ?? model, 100)),
          value: model,
        })),
      ], TOPIC_START_DEFAULT)] : [{ tag: 'markdown', content: modelLabel }]),
      submit(false),
      ...(worktrees.length ? [
        { tag: 'hr' },
        {
          tag: 'multi_select_static', name: 'topic_start_worktree_repos', width: 'fill',
          placeholder: plainText(t('card.repo.placeholder_worktree_multi', undefined, loc)), options: worktrees,
        },
        {
          tag: 'input', name: 'topic_start_branch', width: 'fill',
          placeholder: plainText(t('card.repo.worktree_branch_placeholder', undefined, loc)),
        },
        submit(true),
      ] : []),
    ];
    const json = JSON.stringify({
      schema: '2.0', config: { update_multi: true, width_mode: 'default' },
      header: cardHeader(t('card.topic_start.title', undefined, loc), 'blue'),
      body: { elements: [{ tag: 'form', name: 'topic_start', elements }] },
    });
    return { json, repoChoices };
  };
  let card = render();
  while (Buffer.byteLength(card.json) > REPO_SELECT_CARD_MAX_BYTES) {
    // Preserve the manual path and ordinary confirm at every step. Worktree
    // choices go first, then repository options, then model choices as a last
    // resort. Re-measure the complete JSON so escaped path bytes are included.
    if (worktreeLimit > 0) worktreeLimit = Math.floor(worktreeLimit / 2);
    else if (repoLimit > 1) repoLimit = Math.max(1, Math.floor(repoLimit / 2));
    else if (modelLimit > 0) modelLimit = Math.floor(modelLimit / 2);
    else break;
    card = render();
  }
  return card;
}

const posting = new WeakSet<DaemonSession>();

export async function publishTopicStartCard(
  ds: DaemonSession,
  activeSessions: Map<string, DaemonSession>,
  reply: (anchor: string, content: string, msgType?: string, appId?: string) => Promise<string>,
  options?: { projects?: ProjectInfo[]; selectedPath?: string },
): Promise<void> {
  const key = activeSessionKey(ds);
  const oldCard = ds.repoCardMessageId;
  const current = () => activeSessions.get(key) === ds && ds.pendingRepo
    && ds.session.pendingRepoSetup?.requiresConfirmation && ds.repoCardMessageId === oldCard
    && !ds.initialStartPending && !ds.pendingRepoCommitInFlight && !ds.worktreeCreating;
  if (!current() || posting.has(ds)) return;
  posting.add(ds);
  const anchor = sessionAnchorId(ds);
  const loc = localeForBot(ds.larkAppId);
  const withdraw = (id: string) => { void deleteMessage(ds.larkAppId, id).catch(() => {}); };
  let messageId: string | undefined;
  try {
    const projects = options?.projects ?? scanMultipleProjects(
      getProjectScanDirs(ds).filter(existsSync), 3, repoPickerScanOptions(),
    );
    const recent = recentRepoChoices(ds, projects);
    const ordered = [...new Map([...recent, ...projects].map(project => [project.path, project])).values()];
    const rawModelCommand = topicStartRawInputSelectsModel(ds.pendingRawInput);
    const cfg = !rawModelCommand && topicStartCanChooseModel(ds)
      ? await sessionModelPickerData(ds, { includeLoad: false }).catch(() => undefined)
      : undefined;
    if (!current()) return;
    const cwd = getSessionWorkingDir(ds);
    const card = buildTopicStartCard({
      rootId: anchor, sessionId: ds.session.sessionId, projects: ordered,
      defaultDir: validateWorkingDir(cwd, loc).ok ? cwd : undefined,
      selectedPath: options?.selectedPath,
      models: cfg?.canApply() ? cfg.models : undefined,
      modelLabels: cfg?.modelLabels, pinnedModel: ds.session.modelPin?.model,
      rawModelCommand, locale: loc,
    });
    messageId = await reply(anchor, card.json, 'interactive', ds.larkAppId);
    if (!messageId) throw new Error('empty card message id');
    if (!current()) {
      withdraw(messageId);
      return;
    }
    persistPendingRepoCardMessageId(ds, messageId);
    ds.repoCardMessageId = messageId;
    ds.topicStartRepoChoices = card.repoChoices;
    if (oldCard && oldCard !== messageId) withdraw(oldCard);
    announcePendingRepoSession(ds);
  } catch (err) {
    if (messageId && messageId !== ds.repoCardMessageId) withdraw(messageId);
    logger.warn(`[${ds.session.sessionId.slice(0, 8)}] Topic startup card failed: ${String(err)}`);
    if (current()) {
      await reply(anchor, t('card.topic_start.reopen', undefined, loc), 'text', ds.larkAppId).catch(() => {});
      announcePendingRepoSession(ds);
    }
  } finally {
    posting.delete(ds);
  }
}

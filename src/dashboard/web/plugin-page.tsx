import * as React from 'react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import { PLUGIN_PINS_CHANGED_EVENT } from './plugin-events.js';
import { readControlCsrfToken } from './control-csrf.js';
import {
  createRequestEpochGuard,
  PluginModuleOriginError,
  pluginWriteHeaders,
  readPluginApiJson,
  resolveSameOriginPluginModuleUrl,
} from './plugin-page-model.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { ModalDialog } from './modal-dialog.js';
import { RefreshIconButton } from './dashboard-components.js';
import { useDashboardLocale, useT } from './react-hooks.js';
import { t as translateUi, ui } from './ui.js';
import type { DashboardLocale } from './i18n.js';
import {
  localizePluginCategory,
  resolveInstalledPluginText,
  resolveMarketEntryText,
} from './plugin-i18n.js';
import type { PluginMarketEntry, PluginInstallPlan } from '../plugin-market.js';

interface DashboardPluginEntry {
  pluginId: string;
  id: string;
  route: string;
  url: string;
  displayName?: string;
  pinned?: boolean;
}

interface PluginServiceDeclaration {
  mode?: 'manual' | 'auto' | string;
}

interface PluginServiceReport {
  pluginId: string;
  action: string;
  mode?: 'manual' | 'auto' | string;
  status?: string;
  pid?: number;
  port?: number;
  warning?: string;
  openUrl?: string;
  healthUrl?: string;
}

interface PluginSkillContribution {
  name?: string;
  path?: string;
}

interface PluginMcpContribution {
  name?: string;
  transport?: string;
  privateRef?: string;
}

interface PluginCliCommand {
  name: string;
  description?: string;
}

interface GatewayAdapterReport {
  cliId: string;
  state: 'installed' | 'unchanged' | 'configured' | 'removed' | 'absent' | 'adapter-required';
  configPath?: string;
  warning?: string;
}

interface GatewayServerDiagnostic {
  pluginId: string;
  serverName: string;
  status: 'connected' | 'failed';
  transport: string;
  error?: string;
  tools?: number;
  prompts?: number;
  resources?: number;
  sessionId?: string;
  generatedAt?: string;
}

interface ManagedPlugin {
  id: string;
  packageName: string;
  version: string;
  source?: {
    type?: 'npm' | 'local' | 'github-release' | string;
    spec?: string;
    link?: boolean;
    repo?: string;
    tag?: string;
    asset?: string;
    integrity?: string;
  };
  stateHash?: string;
  displayName?: string;
  description?: string;
  audience?: string;
  contributions?: {
    skills?: PluginSkillContribution[];
    mcp?: PluginMcpContribution;
    dashboard?: Array<{ id: string; route: string; entry: string }>;
    cli?: { entry?: string; commands?: PluginCliCommand[] };
    service?: { entry?: string; mode?: string };
    webhooks?: { schemaVersion: 1; maxBodyBytes?: number; routes: Array<{ path: string; prefix?: true; endpoint?: string; maxBodyBytes?: number }> };
    prerequisites?: { entry: string };
  };
  dependencies?: string[];
  skillsCount?: number;
  mcpCount?: number;
  dashboard?: Array<{ id: string; route: string; entry: string; url: string }>;
  service?: PluginServiceDeclaration;
  serviceReport?: PluginServiceReport;
  pinnedToSidebar?: boolean;
  enabledGlobal?: boolean;
  enabledByBot?: Record<string, boolean>;
  gatewayAdapters?: GatewayAdapterReport[];
  mcpDiagnostics?: GatewayServerDiagnostic[];
}

interface PluginBotScope {
  id: string;
  name: string;
  plugins: string[];
}

interface PluginManagementPayload {
  plugins: ManagedPlugin[];
  globalPlugins: string[];
  bots: PluginBotScope[];
  gatewayAdapters: GatewayAdapterReport[];
}

interface PluginFeedback {
  title: string;
  message: string;
}

interface PluginNotice {
  message: string;
  pluginId?: string;
  dashboardRoute?: string;
}

type PluginServiceAction = 'start' | 'stop' | 'restart';
type PendingToggles = ReadonlyMap<string, boolean>;
export type PluginDashboardApi = ReturnType<typeof createPluginDashboardApi>;
type PluginDashboardComponent = ComponentType<{ pluginId: string; api: PluginDashboardApi }>;
interface PluginManagementContext {
  presentation: { displayName: string; audience?: string; description?: string; version: string };
  scope: {
    globalEnabled: boolean;
    globalPending: boolean;
    busy: boolean;
    bots: Array<{ id: string; name: string; enabled: boolean }>;
    onToggle(scope: string, enabled: boolean): void;
  };
}
interface IntegratedManagement {
  Component?: ComponentType<{ pluginId: string; api: PluginDashboardApi; onReadinessChange(ready: boolean): void }>;
  LayoutComponent?: ComponentType<{ pluginId: string; api: PluginDashboardApi; management: PluginManagementContext; onReadinessChange(ready: boolean): void }>;
}

export function integratedManagementExport(mod: unknown): IntegratedManagement | null {
  const value = (mod as { management?: { version?: unknown; placement?: unknown; Component?: unknown } })?.management;
  const layout = (mod as { managementLayout?: { version?: unknown; placement?: unknown; Component?: unknown } })?.managementLayout;
  const Component = value?.version === 1 && value.placement === 'before-scope-controls' && typeof value.Component === 'function'
    ? value.Component as IntegratedManagement['Component'] : undefined;
  const LayoutComponent = layout?.version === 1 && layout.placement === 'dialog-body' && typeof layout.Component === 'function'
    ? layout.Component as IntegratedManagement['LayoutComponent'] : undefined;
  return Component || LayoutComponent ? {
    ...(Component ? { Component } : {}), ...(LayoutComponent ? { LayoutComponent } : {}),
  } : null;
}

/**
 * The dialog can only mirror prerequisite readiness when a single same-origin
 * management entry exists to mount. A prerequisites plugin without one has no
 * surface to report state, so the frontend must not gate the toggles: the
 * server-side assertPluginPrerequisitesReady stays the authoritative fail-closed
 * check on every enable write.
 */
export function frontendManagesPrerequisiteGate(requiresPreparation: boolean, entryUrl: string | undefined): boolean {
  return requiresPreparation && !!entryUrl;
}

function defaultLoadPluginModule(url: string): Promise<unknown> {
  return import(/* @vite-ignore */ url);
}

export function PluginManagementSurface(props: {
  plugin: ManagedPlugin;
  management: PluginManagementContext;
  loadModule?: (url: string) => Promise<unknown>;
  children(canEnable: boolean, layout: ReactNode): ReactNode;
}): React.JSX.Element {
  const t = useT();
  const [loaded, setLoaded] = useState(false);
  const [surface, setSurface] = useState<IntegratedManagement | null>(null);
  const [errorKey, setErrorKey] = useState<string>('');
  const [ready, setReady] = useState(false);
  const loadGuardRef = useRef(createRequestEpochGuard());
  const requiresPreparation = !!props.plugin.contributions?.prerequisites;
  const entry = props.plugin.dashboard?.length === 1 ? props.plugin.dashboard[0] : undefined;
  const managed = frontendManagesPrerequisiteGate(requiresPreparation, entry?.url);
  useEffect(() => {
    const guard = loadGuardRef.current;
    const epoch = guard.begin();
    setLoaded(false);
    setSurface(null);
    setErrorKey('');
    setReady(false);
    if (!entry?.url) {
      setLoaded(true);
      return () => { guard.invalidate(); };
    }
    let moduleUrl: string;
    try {
      moduleUrl = resolveSameOriginPluginModuleUrl(
        entry.url,
        globalThis.location?.href ?? '',
        { searchParams: { managementVersion: props.plugin.version } },
      );
    } catch {
      setLoaded(true);
      setErrorKey('plugins.surface.sameOriginRequired');
      return () => { guard.invalidate(); };
    }
    const loader = props.loadModule ?? defaultLoadPluginModule;
    void loader(moduleUrl).then(mod => {
      if (guard.isCurrent(epoch)) { setSurface(integratedManagementExport(mod)); setLoaded(true); }
    }).catch(() => {
      if (guard.isCurrent(epoch)) { setErrorKey('plugins.surface.loadFailed'); setLoaded(true); }
    });
    return () => { guard.invalidate(); };
  }, [entry?.url, props.loadModule, props.plugin.id, props.plugin.version]);
  const api = useMemo(() => pluginDashboardApi(props.plugin.id), [props.plugin.id]);
  const Component = surface?.Component;
  const LayoutComponent = surface?.LayoutComponent;
  return <>
    {managed && !LayoutComponent ? <div data-plugin-prerequisites={props.plugin.id}>
      {!loaded ? <div role="status" className="plugin-muted">{t('plugins.surface.checkingPrerequisites')}</div>
        : Component ? <Component pluginId={props.plugin.id} api={api} onReadinessChange={setReady} />
          : <div className="plugin-warning" role="alert">{errorKey ? t(errorKey) : t('plugins.surface.prerequisitesUnavailable')}</div>}
    </div> : null}
    {props.children(!managed || ready, LayoutComponent
      ? <LayoutComponent pluginId={props.plugin.id} api={api} management={props.management} onReadinessChange={setReady} />
      : null)}
  </>;
}

async function fetchPluginEntries(fetchImpl: typeof fetch = globalThis.fetch): Promise<DashboardPluginEntry[]> {
  const res = await fetchImpl('/api/plugins/dashboard');
  const body = await readPluginApiJson<{ plugins?: DashboardPluginEntry[] }>(res);
  return Array.isArray(body?.plugins) ? body.plugins : [];
}

function normalizePluginManagementPayload(body: any): PluginManagementPayload {
  return {
    plugins: Array.isArray(body?.plugins) ? body.plugins : [],
    globalPlugins: Array.isArray(body?.globalPlugins) ? body.globalPlugins : [],
    bots: Array.isArray(body?.bots) ? body.bots : [],
    gatewayAdapters: Array.isArray(body?.gatewayAdapters) ? body.gatewayAdapters : [],
  };
}

async function fetchPluginManagement(fetchImpl: typeof fetch = globalThis.fetch): Promise<PluginManagementPayload> {
  const res = await fetchImpl('/api/plugins');
  return normalizePluginManagementPayload(await readPluginApiJson(res));
}

async function putPluginToggle(
  pluginId: string,
  enabled: boolean,
  scope: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<PluginManagementPayload> {
  const suffix = scope === 'global' ? 'global' : `bots/${encodeURIComponent(scope)}`;
  const res = await fetchImpl(`/api/plugins/${encodeURIComponent(pluginId)}/${suffix}`, {
    method: 'PUT',
    headers: pluginWriteHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ enabled }),
  });
  return normalizePluginManagementPayload(await readPluginApiJson(res));
}

async function putPluginPin(
  pluginId: string,
  pinned: boolean,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<PluginManagementPayload> {
  const res = await fetchImpl(`/api/plugins/${encodeURIComponent(pluginId)}/pin`, {
    method: 'PUT',
    headers: pluginWriteHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ pinned }),
  });
  return normalizePluginManagementPayload(await readPluginApiJson(res));
}

async function postServiceAction(
  pluginId: string,
  action: PluginServiceAction,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<PluginManagementPayload> {
  const res = await fetchImpl(`/api/plugins/${encodeURIComponent(pluginId)}/services/${action}`, {
    method: 'POST',
    headers: pluginWriteHeaders(),
  });
  return normalizePluginManagementPayload(await readPluginApiJson(res));
}

function Tags(props: { values?: readonly string[] }): React.JSX.Element {
  if (!props.values?.length) return <span className="plugin-muted">-</span>;
  return <>{props.values.map(value => <span className="plugin-chip" key={value}>{value}</span>)}</>;
}

function InlineCode(props: { children: ReactNode }): React.JSX.Element {
  return <code className="plugin-inline-code">{props.children}</code>;
}

function InfoRows(props: { rows: Array<{ label: string; content: ReactNode }> }): React.JSX.Element {
  const t = useT();
  if (props.rows.length === 0) return <div className="plugin-empty-state">{t('plugins.emptyContent')}</div>;
  return (
    <div className="plugin-info-table">
      {props.rows.map((row, index) => (
        <div className="plugin-info-row" key={`${row.label}:${index}`}>
          <span>{row.label}</span>
          <div>{row.content}</div>
        </div>
      ))}
    </div>
  );
}

function PanelHeading(props: { title: string; description: string }): React.JSX.Element {
  return (
    <div className="plugin-tab-panel-head">
      <h3>{props.title}</h3>
      <p>{props.description}</p>
    </div>
  );
}

function EmptyPanel(props: { children: ReactNode }): React.JSX.Element {
  return <div className="plugin-empty-state">{props.children}</div>;
}

function serviceLabel(report?: PluginServiceReport): string {
  if (!report) return 'unknown';
  return report.status || report.action;
}

export type InstalledPluginSourceKind = 'local' | 'npm' | 'github-release';

export function classifyInstalledPluginSource(plugin: Pick<ManagedPlugin, 'source'>): InstalledPluginSourceKind {
  if (plugin.source?.type === 'github-release') return 'github-release';
  if (plugin.source?.type === 'local' || plugin.source?.spec?.startsWith('file:') === true) return 'local';
  return 'npm';
}

export function installedPluginSourceLabel(plugin: Pick<ManagedPlugin, 'source'>): string {
  const kind = classifyInstalledPluginSource(plugin);
  if (kind === 'local') return translateUi('plugins.source.local');
  if (kind === 'github-release') {
    if (plugin.source?.repo && plugin.source?.tag) {
      return `GitHub Release (${plugin.source.repo}@${plugin.source.tag})`;
    }
    return translateUi('plugins.source.githubRelease');
  }
  return translateUi('plugins.source.npm');
}

export function isOfficialMarketPlugin(entry: Pick<PluginMarketEntry, 'official' | 'package'>): boolean {
  return entry.official === true || entry.package.startsWith('@botmux-ai/');
}

export function marketEntrySourceLabel(entry: Pick<PluginMarketEntry, 'distribution'>): string {
  return entry.distribution?.type === 'github-release' ? 'GitHub Release' : 'npm';
}

export function installPlanSourceLabel(
  plan: Pick<PluginInstallPlan, 'sourceType' | 'releaseRepo' | 'releaseTag'>,
): string {
  if (plan.sourceType === 'github-release') {
    if (plan.releaseRepo && plan.releaseTag) return `GitHub Release (${plan.releaseRepo}@${plan.releaseTag})`;
    if (plan.releaseTag) return `GitHub Release (${plan.releaseTag})`;
    return 'GitHub Release';
  }
  return 'npm';
}

function serviceDisplayLabel(t: typeof translateUi, report?: PluginServiceReport): string {
  const label = serviceLabel(report);
  if (label === 'online' || label === 'started' || label === 'already-running') return t('plugins.service.status.running');
  if (label === 'stopped' || label === 'not-running') return t('plugins.service.status.stopped');
  if (label === 'failed') return t('plugins.service.status.failed');
  return t('plugins.service.status.unknown');
}

function serviceLifecycleLabel(t: typeof translateUi, service: PluginServiceDeclaration): string {
  if (service.mode === 'manual') return t('plugins.service.lifecycle.manual');
  if (service.mode === 'auto') return t('plugins.service.lifecycle.auto');
  return t('plugins.service.lifecycle.unknown');
}

function serviceModeLabel(t: typeof translateUi, service: PluginServiceDeclaration): string {
  if (service.mode === 'manual') return t('plugins.service.mode.manual');
  if (service.mode === 'auto') return t('plugins.service.mode.auto');
  return t('plugins.service.mode.unknown');
}

function serviceStatusClass(report?: PluginServiceReport): string {
  const label = serviceLabel(report);
  if (label === 'online' || label === 'started' || label === 'already-running') return 'plugin-status-ok';
  if (label === 'stopped' || label === 'not-running') return 'plugin-status-idle';
  if (label === 'failed') return 'plugin-status-bad';
  return 'plugin-status-muted';
}

function ServiceAccessLink(props: { url?: string; health?: boolean }): React.JSX.Element {
  const t = useT();
  if (!props.url) {
    return (
      <span className="plugin-muted">
        {props.health ? t('plugins.service.noHealthCheck') : t('plugins.service.noAccessUrl')}
      </span>
    );
  }
  return (
    <a
      className={`plugin-link${props.health ? '' : ' plugin-service-url'}`}
      href={props.url}
      target="_blank"
      rel="noreferrer"
    >
      {props.health ? t('plugins.service.field.healthCheck') : props.url}
    </a>
  );
}

function ServiceDetails(props: { plugin: ManagedPlugin }): React.JSX.Element {
  const t = useT();
  const { plugin } = props;
  if (!plugin.service) return <EmptyPanel>{t('plugins.service.empty')}</EmptyPanel>;
  const report = plugin.serviceReport;
  const rows: Array<{ label: string; content: ReactNode }> = [
    {
      label: t('plugins.service.field.status'),
      content: <span className={`plugin-status ${serviceStatusClass(report)}`}>{serviceDisplayLabel(t, report)}</span>,
    },
    { label: t('plugins.service.field.mode'), content: <Tags values={[serviceModeLabel(t, plugin.service)]} /> },
    { label: t('plugins.service.field.lifecycle'), content: <span>{serviceLifecycleLabel(t, plugin.service)}</span> },
    {
      label: t('plugins.service.field.port'),
      content: report?.port ? <InlineCode>{report.port}</InlineCode> : <span className="plugin-muted">{t('plugins.service.unreported')}</span>,
    },
    {
      label: t('plugins.service.field.pid'),
      content: report?.pid ? <InlineCode>{report.pid}</InlineCode> : <span className="plugin-muted">{t('plugins.service.unreported')}</span>,
    },
    { label: t('plugins.service.field.accessUrl'), content: <ServiceAccessLink url={report?.openUrl} /> },
    { label: t('plugins.service.field.healthCheck'), content: <ServiceAccessLink url={report?.healthUrl} health /> },
  ];
  return (
    <>
      <InfoRows rows={rows} />
      {report?.warning ? <div className="plugin-warning">{report.warning}</div> : null}
    </>
  );
}

function ServiceActions(props: {
  plugin: ManagedPlugin;
  busy: boolean;
  onAction(action: PluginServiceAction): void;
}): React.JSX.Element | null {
  const t = useT();
  const { plugin } = props;
  if (!plugin.service) return null;
  const report = plugin.serviceReport;
  return (
    <section className="plugin-action-group">
      <div className="plugin-action-head">
        <span>{t('plugins.service.heading')}</span>
        <strong>{serviceModeLabel(t, plugin.service)}</strong>
        <span className={`plugin-status ${serviceStatusClass(report)}`}>{serviceDisplayLabel(t, report)}</span>
      </div>
      <div className="plugin-action-meta">
        {report?.port ? <span>{t('plugins.service.portValue', { port: report.port })}</span> : null}
        {report?.pid ? <span>{t('plugins.service.pidValue', { pid: report.pid })}</span> : null}
        <ServiceAccessLink url={report?.openUrl} />
      </div>
      <div className="plugin-service-actions">
        {(['start', 'stop', 'restart'] as const).map(action => (
          <button
            type="button"
            className="btn-link"
            data-plugin-service={plugin.id}
            data-action={action}
            disabled={props.busy}
            onClick={() => props.onAction(action)}
            key={action}
          >
            {action === 'start'
              ? t('plugins.service.start')
              : action === 'stop'
                ? t('plugins.service.stop')
                : t('plugins.service.restart')}
          </button>
        ))}
      </div>
    </section>
  );
}

function DashboardActions(props: { plugin: ManagedPlugin }): React.JSX.Element | null {
  const t = useT();
  const entries = props.plugin.dashboard ?? [];
  if (entries.length === 0) return null;
  return (
    <section className="plugin-settings-access" aria-label={t('plugins.settingsAria')}>
      <div className="plugin-action-links">
        {entries.map(entry => (
          <a className="btn-link primary" href={entry.route} key={entry.id}>
            {entries.length === 1 ? t('plugins.action.openSettings') : t('plugins.action.openEntry', { id: entry.id })}
          </a>
        ))}
      </div>
    </section>
  );
}

function PluginActionArea(props: {
  plugin: ManagedPlugin;
  busy: boolean;
  onServiceAction(action: PluginServiceAction): void;
}): React.JSX.Element | null {
  const t = useT();
  const hasService = Boolean(props.plugin.service);
  if (!hasService) return null;
  return (
    <div className="plugin-action-area" aria-label={t('plugins.operationsAria', { id: props.plugin.id })}>
      <div className="plugin-action-title">
        <span>{t('plugins.backgroundService')}</span>
      </div>
      <div className="plugin-action-grid">
        <ServiceActions plugin={props.plugin} busy={props.busy} onAction={props.onServiceAction} />
      </div>
    </div>
  );
}

function TabPanel(props: { id: string; active: boolean; children: ReactNode }): React.JSX.Element {
  return (
    <section
      className={`plugin-tab-panel${props.active ? ' is-active' : ''}`}
      role="tabpanel"
      data-plugin-panel={props.id}
    >
      {props.children}
    </section>
  );
}

function SkillsPanel(props: { plugin: ManagedPlugin; active: boolean }): React.JSX.Element {
  const t = useT();
  const skills = props.plugin.contributions?.skills ?? [];
  const rows = skills.map(skill => ({
    label: skill.name || skill.path || 'skill',
    content: skill.path ? <InlineCode>{skill.path}</InlineCode> : <span className="plugin-muted">{t('plugins.tabs.skillsNoPath')}</span>,
  }));
  return (
    <TabPanel id="skills" active={props.active}>
      <PanelHeading title={t('plugins.tabs.skills')} description={t('plugins.tabs.skillsDesc')} />
      {rows.length > 0 ? <InfoRows rows={rows} /> : <EmptyPanel>{t('plugins.tabs.skillsEmpty')}</EmptyPanel>}
    </TabPanel>
  );
}

function McpPanel(props: { plugin: ManagedPlugin; active: boolean }): React.JSX.Element {
  const t = useT();
  const plugin = props.plugin;
  const server = plugin.contributions?.mcp;
  const serverRows: Array<{ label: string; content: ReactNode }> = server ? [{
    label: server.name || 'mcp',
    content: (
      <div className="plugin-info-stack">
        <div><span>{t('plugins.tabs.mcpTransport')}</span><Tags values={[server.transport || 'stdio']} /></div>
        <div><span>{t('plugins.tabs.mcpRuntimeConfig')}</span><Tags values={[t('plugins.tabs.mcpProtected')]} /></div>
      </div>
    ),
  }] : [];
  const gatewayRows = (plugin.gatewayAdapters ?? []).map(adapter => ({
    label: adapter.cliId,
    content: (
      <div className="plugin-info-stack">
        <div>
          <span>{t('plugins.tabs.mcpGateway')}</span>
          <Tags values={[
            adapter.state === 'configured' || adapter.state === 'unchanged' || adapter.state === 'installed'
              ? t('plugins.tabs.mcpGatewayConnected')
              : adapter.state === 'adapter-required'
                ? t('plugins.tabs.mcpGatewayAdapterRequired')
                : t('plugins.tabs.mcpGatewayAbsent'),
          ]} />
        </div>
        {adapter.configPath ? <div><span>{t('plugins.tabs.mcpConfigTarget')}</span><InlineCode>{adapter.configPath}</InlineCode></div> : null}
        {adapter.warning ? <div className="plugin-warning">{adapter.warning}</div> : null}
      </div>
    ),
  }));
  const diagnosticRows = (plugin.mcpDiagnostics ?? []).map(item => ({
    label: item.serverName,
    content: (
      <div className="plugin-info-stack">
        <div>
          <span>{t('plugins.tabs.mcpRecentConn')}</span>
          <Tags values={[item.status === 'connected' ? t('plugins.tabs.mcpConnOk') : t('plugins.tabs.mcpConnFailed'), item.transport]} />
        </div>
        <div>
          <span>{t('plugins.tabs.mcpCapabilities')}</span>
          <Tags values={[`Tools ${item.tools ?? 0}`, `Prompts ${item.prompts ?? 0}`, `Resources ${item.resources ?? 0}`]} />
        </div>
        {item.sessionId ? <div><span>{t('plugins.tabs.mcpSession')}</span><InlineCode>{item.sessionId}</InlineCode></div> : null}
        {item.error ? <div className="plugin-warning">{item.error}</div> : null}
      </div>
    ),
  }));
  return (
    <TabPanel id="mcp" active={props.active}>
      <PanelHeading title={t('plugins.tabs.mcp')} description={t('plugins.tabs.mcpDesc')} />
      {gatewayRows.length > 0 ? <InfoRows rows={gatewayRows} /> : null}
      {diagnosticRows.length > 0 ? <InfoRows rows={diagnosticRows} /> : null}
      {serverRows.length > 0 ? <InfoRows rows={serverRows} /> : <EmptyPanel>{t('plugins.tabs.mcpEmpty')}</EmptyPanel>}
    </TabPanel>
  );
}

function CliPanel(props: { plugin: ManagedPlugin; active: boolean }): React.JSX.Element {
  const t = useT();
  const cli = props.plugin.contributions?.cli;
  const rows: Array<{ label: string; content: ReactNode }> = [
    ...(cli?.entry ? [{ label: t('plugins.tabs.cliEntry'), content: <InlineCode>{cli.entry}</InlineCode> }] : []),
    ...(cli?.commands ?? []).map(command => ({
      label: command.name,
      content: command.description ? <span>{command.description}</span> : <span className="plugin-muted">{t('plugins.tabs.cliNoDescription')}</span>,
    })),
  ];
  return (
    <TabPanel id="cli" active={props.active}>
      <PanelHeading title={t('plugins.tabs.cli')} description={t('plugins.tabs.cliDesc')} />
      {rows.length > 0 ? <InfoRows rows={rows} /> : <EmptyPanel>{t('plugins.tabs.cliEmpty')}</EmptyPanel>}
    </TabPanel>
  );
}

function DashboardPanel(props: { plugin: ManagedPlugin; active: boolean }): React.JSX.Element {
  const t = useT();
  const rows = (props.plugin.dashboard ?? []).map(entry => ({
    label: entry.id,
    content: (
      <div className="plugin-info-stack">
        <div><span>{t('plugins.tabs.dashboardRoute')}</span><InlineCode>{entry.route}</InlineCode></div>
        <div><span>{t('plugins.tabs.dashboardEntry')}</span><InlineCode>{entry.entry}</InlineCode></div>
      </div>
    ),
  }));
  return (
    <TabPanel id="dashboard" active={props.active}>
      <PanelHeading title={t('plugins.tabs.dashboard')} description={t('plugins.tabs.dashboardDesc')} />
      {rows.length > 0 ? <InfoRows rows={rows} /> : <EmptyPanel>{t('plugins.tabs.dashboardEmpty')}</EmptyPanel>}
    </TabPanel>
  );
}

function ServicePanel(props: { plugin: ManagedPlugin; active: boolean }): React.JSX.Element {
  const t = useT();
  return (
    <TabPanel id="service" active={props.active}>
      <PanelHeading title={t('plugins.tabs.service')} description={t('plugins.tabs.serviceDesc')} />
      <ServiceDetails plugin={props.plugin} />
    </TabPanel>
  );
}

function PluginTabs(props: { plugin: ManagedPlugin }): React.JSX.Element {
  const t = useT();
  const locale = useDashboardLocale();
  const commands = props.plugin.contributions?.cli?.commands ?? [];
  const tabs = useMemo(() => [
    { id: 'skills', label: t('plugins.tabs.skills'), count: props.plugin.skillsCount ?? 0, hint: t('plugins.tabs.skillsHint') },
    { id: 'mcp', label: t('plugins.tabs.mcp'), count: props.plugin.mcpCount ?? 0, hint: t('plugins.tabs.mcpHint') },
    { id: 'cli', label: t('plugins.tabs.cli'), count: commands.length, hint: t('plugins.tabs.cliHint') },
    { id: 'dashboard', label: t('plugins.tabs.dashboard'), count: props.plugin.dashboard?.length ?? 0, hint: t('plugins.tabs.dashboardHint') },
    {
      id: 'service',
      label: t('plugins.tabs.service'),
      count: props.plugin.service ? 1 : 0,
      hint: props.plugin.service ? serviceModeLabel(t, props.plugin.service) : t('plugins.tabs.serviceNoneHint'),
    },
  ], [commands.length, locale, props.plugin.dashboard?.length, props.plugin.mcpCount, props.plugin.service, props.plugin.skillsCount, t]);
  const [activeTab, setActiveTab] = useState(() => tabs.find(tab => tab.count > 0)?.id ?? 'skills');
  return (
    <div className="plugin-tabs">
      <div className="plugin-tab-list" role="tablist" aria-label={t('plugins.capabilitiesAria', { id: props.plugin.id })}>
        {tabs.filter(tab => tab.count > 0).map(tab => (
          <button
            type="button"
            className={`plugin-tab-button${activeTab === tab.id ? ' is-active' : ''}`}
            role="tab"
            aria-selected={activeTab === tab.id}
            data-plugin-tab={tab.id}
            onClick={() => setActiveTab(tab.id)}
            key={tab.id}
          >
            <strong>{tab.count}</strong>
            <span>{tab.label}</span>
          </button>
        ))}
      </div>
      <div className="plugin-tab-panels">
        <SkillsPanel plugin={props.plugin} active={activeTab === 'skills'} />
        <McpPanel plugin={props.plugin} active={activeTab === 'mcp'} />
        <CliPanel plugin={props.plugin} active={activeTab === 'cli'} />
        <DashboardPanel plugin={props.plugin} active={activeTab === 'dashboard'} />
        <ServicePanel plugin={props.plugin} active={activeTab === 'service'} />
      </div>
    </div>
  );
}

function toggleKey(pluginId: string, scope: string): string {
  return `${pluginId}:${scope}`;
}

function pluginEnabledInScope(plugin: ManagedPlugin, scope: string, pendingToggles: PendingToggles): boolean {
  const pending = pendingToggles.get(toggleKey(plugin.id, scope));
  if (pending !== undefined) return pending;
  if (scope === 'global') return plugin.enabledGlobal === true;
  return plugin.enabledByBot?.[scope] === true;
}

function PluginEnableRow(props: {
  plugin: ManagedPlugin;
  scope: string;
  label: string;
  hint: string;
  checked: boolean;
  busy: boolean;
  canEnable: boolean;
  onToggle(scope: string, enabled: boolean): void;
}): React.JSX.Element {
  return (
    <label className="toggle-row plugin-enable-row">
      <span className="plugin-enable-copy">
        <strong>{props.label}</strong>
        <small>{props.hint}</small>
      </span>
      <input
        type="checkbox"
        data-plugin-toggle={props.scope}
        data-plugin-id={props.plugin.id}
        checked={props.checked}
        disabled={props.busy || (!props.checked && !props.canEnable)}
        onChange={event => props.onToggle(props.scope, event.currentTarget.checked)}
      />
      <span className="switch" aria-hidden="true"></span>
    </label>
  );
}

function PluginBotSettings(props: {
  plugin: ManagedPlugin;
  displayName?: string;
  bots: PluginBotScope[];
  pendingToggles: PendingToggles;
  busy: boolean;
  canEnable: boolean;
  globalEnabled: boolean;
  globalTogglePending: boolean;
  onToggle(scope: string, enabled: boolean): void;
}): React.JSX.Element {
  const t = useT();
  const { plugin, bots, pendingToggles } = props;
  const displayName = props.displayName || plugin.displayName || plugin.id;
  return (
    <section className="plugin-enable-panel" aria-label={t('plugins.botScope.aria', { name: displayName })}>
      <div className="plugin-enable-panel-head">
        <div>
          <strong>{t('plugins.botScope.title')}</strong>
          <small>{t('plugins.botScope.desc')}</small>
        </div>
        <label className="toggle-row plugin-global-toggle">
          <input
            type="checkbox"
            data-plugin-toggle="global"
            data-plugin-id={plugin.id}
            checked={props.globalEnabled}
            disabled={props.busy || (!props.globalEnabled && !props.canEnable)}
            onChange={event => props.onToggle('global', event.currentTarget.checked)}
          />
          <span className="switch" aria-hidden="true"></span>
          <span>{t('plugins.botScope.enableAll')}</span>
        </label>
      </div>
      {props.globalTogglePending ? (
        <div className="plugin-enable-empty">{t('plugins.botScope.updatingGlobal')}</div>
      ) : props.globalEnabled ? (
        <div className="plugin-enable-empty">{t('plugins.botScope.allEnabledHint', { count: bots.length })}</div>
      ) : (
        <div className="plugin-enable-list">
          {bots.map(bot => {
            const checked = pluginEnabledInScope(plugin, bot.id, pendingToggles);
            return (
              <PluginEnableRow
                plugin={plugin}
                scope={bot.id}
                label={bot.name}
                hint={checked ? t('plugins.botScope.currentEnabled') : t('plugins.botScope.currentDisabled')}
                checked={checked}
                busy={props.busy}
                canEnable={props.canEnable}
                onToggle={props.onToggle}
                key={bot.id}
              />
            );
          })}
          {bots.length === 0 ? <div className="plugin-enable-empty">{t('plugins.botScope.noBots')}</div> : null}
        </div>
      )}
    </section>
  );
}

function FeedbackDialog(props: { feedback: PluginFeedback | null; onClose(): void }): React.JSX.Element {
  const t = useT();
  return (
    <ModalDialog
      className="plugin-feedback-dialog"
      data-plugin-feedback-dialog
      open={!!props.feedback}
      onClose={props.onClose}
      onOpenError={(_error, dialog) => dialog.setAttribute('open', '')}
    >
      <article>
        <header>
          <span className="plugin-feedback-mark" aria-hidden="true">!</span>
          <div>
            <p>{t('plugins.feedback.notSaved')}</p>
            <h2 data-plugin-feedback-title>{props.feedback?.title ?? t('plugins.feedback.defaultTitle')}</h2>
          </div>
        </header>
        <p className="plugin-feedback-message" data-plugin-feedback-message>{props.feedback?.message}</p>
        <footer><button type="button" className="btn-link" data-plugin-feedback-close onClick={props.onClose}>{t('plugins.action.gotIt')}</button></footer>
      </article>
    </ModalDialog>
  );
}

function PluginCard(props: {
  plugin: ManagedPlugin;
  bots: PluginBotScope[];
  pendingToggles: PendingToggles;
  pendingPin?: boolean;
  busy: boolean;
  expanded: boolean;
  onExpandedChange(expanded: boolean): void;
  onToggle(scope: string, enabled: boolean): void;
  onPin(pinned: boolean): void;
  onServiceAction(action: PluginServiceAction): void;
  marketEntry?: PluginMarketEntry;
  onPrepare(): void;
  onUninstall(): void;
}): React.JSX.Element {
  const t = useT();
  const locale = useDashboardLocale();
  const { plugin, expanded, onExpandedChange } = props;
  const localized = resolveInstalledPluginText(plugin, props.marketEntry, locale);
  const title = localized.displayName;
  const description = localized.description;
  const official = props.marketEntry?.id === plugin.id
    && props.marketEntry.package === plugin.packageName
    && isOfficialMarketPlugin(props.marketEntry);
  const depIds = plugin.dependencies ?? [];
  const enabledGlobal = pluginEnabledInScope(plugin, 'global', props.pendingToggles);
  const enabledBotCount = props.bots.filter(bot => pluginEnabledInScope(plugin, bot.id, props.pendingToggles)).length;
  const enabledAnywhere = enabledGlobal || enabledBotCount > 0;
  const globalTogglePending = props.pendingToggles.has(toggleKey(plugin.id, 'global'));
  const hasDashboard = (plugin.dashboard?.length ?? 0) > 0;
  const pinned = props.pendingPin ?? plugin.pinnedToSidebar === true;
  const detailsId = `plugin-details-${plugin.id}`;
  return (
    <article className="bd-card plugin-card plugin-store-card" data-plugin-card={plugin.id}>
      <header className="plugin-card-head">
        <div className="plugin-title-block">
          <div className="plugin-title-row">
            <h2>{title}</h2>
            {official ? <span className="plugin-official-badge" data-official-badge={plugin.id}>{t('plugins.badge.official')}</span> : null}
            <span className={`plugin-status ${enabledAnywhere ? 'plugin-status-ok' : 'plugin-status-idle'}`}>
              {enabledGlobal
                ? t('plugins.status.enabledGlobal')
                : enabledBotCount > 0
                  ? t('plugins.status.enabledByBots', { count: enabledBotCount })
                  : t('plugins.status.disabled')}
            </span>
          </div>
        </div>
      </header>
      {plugin.audience ? <div className="plugin-store-audience"><span>{plugin.audience}</span></div> : null}
      {description ? <p className="plugin-store-description">{description}</p> : null}
      <footer className="plugin-store-footer">
        <span className="plugin-muted">v{plugin.version}</span>
        <button type="button" className="btn-link" data-plugin-expand={plugin.id} onClick={() => onExpandedChange(true)}>{t('plugins.action.manage')}</button>
      </footer>
      <ModalDialog open={expanded} onClose={() => onExpandedChange(false)} className="plugin-store-dialog" aria-label={title}>
        <header className="plugin-store-dialog-head">
          <div className="plugin-store-dialog-title-row">
            <h2>{title}</h2>
            {official ? <span className="plugin-official-badge">{t('plugins.badge.official')}</span> : null}
          </div>
          <button type="button" className="btn-link plugin-store-close" aria-label={t('plugins.action.close')} title={t('plugins.action.close')} onClick={() => onExpandedChange(false)}>×</button>
        </header>
        <div className="plugin-card-expanded" id={detailsId}>
          {expanded ? <PluginManagementSurface plugin={plugin} management={{
            presentation: { displayName: title, audience: plugin.audience, description, version: plugin.version },
            scope: {
              globalEnabled: enabledGlobal, globalPending: globalTogglePending, busy: props.busy,
              bots: props.bots.map(bot => ({ id: bot.id, name: bot.name, enabled: pluginEnabledInScope(plugin, bot.id, props.pendingToggles) })),
              onToggle: props.onToggle,
            },
          }}>{(canEnable, layout) => layout || <>
          <div className="plugin-store-introduction">
            {plugin.audience ? <div className="plugin-store-audience"><span>{plugin.audience}</span></div> : null}
            {description ? <p>{description}</p> : null}
          </div>
          <PluginBotSettings
            plugin={plugin}
            displayName={title}
            bots={props.bots}
            pendingToggles={props.pendingToggles}
            busy={props.busy}
            canEnable={canEnable}
            globalEnabled={enabledGlobal}
            globalTogglePending={globalTogglePending}
            onToggle={props.onToggle}
          />
          <DashboardActions plugin={plugin} />
          <details className="plugin-advanced" key={expanded ? 'open' : 'closed'}>
            <summary>{t('plugins.advancedSettings')}</summary>
            <div className="plugin-card-body">
              <InfoRows rows={[
                { label: t('plugins.meta.pluginId'), content: <InlineCode>{plugin.id}</InlineCode> },
                { label: t('plugins.meta.package'), content: <InlineCode>{plugin.packageName}</InlineCode> },
                { label: t('plugins.meta.version'), content: plugin.version },
                { label: t('plugins.meta.source'), content: installedPluginSourceLabel(plugin) },
                ...(depIds.length ? [{ label: t('plugins.meta.dependencies'), content: depIds.join(', ') }] : []),
              ]} />
            </div>
          {hasDashboard ? (
            <div className="plugin-card-controls">
              <label className="toggle-row plugin-pin-toggle">
                <input
                  type="checkbox"
                  data-plugin-pin={plugin.id}
                  checked={pinned}
                  disabled={props.busy}
                  onChange={event => props.onPin(event.currentTarget.checked)}
                />
                <span className="switch"></span>
                <span className="toggle-tx">
                  <strong>{t('plugins.pin.title')}</strong>
                  <small>{pinned ? t('plugins.pin.pinnedHint') : t('plugins.pin.unpinnedHint')}</small>
                </span>
              </label>
            </div>
          ) : null}
          <PluginActionArea plugin={plugin} busy={props.busy} onServiceAction={props.onServiceAction} />
          <div className="plugin-card-body"><PluginTabs plugin={plugin} /></div>
          </details>
          </>}</PluginManagementSurface> : null}
          <footer className="plugin-store-dialog-foot">
            {props.marketEntry?.package === plugin.packageName ? <button type="button" className="btn-link" disabled={props.busy} onClick={() => { onExpandedChange(false); props.onPrepare(); }}>{t('plugins.action.checkUpdate')}</button> : null}
            <button type="button" className="btn-link plugin-store-danger" disabled={props.busy} onClick={() => { onExpandedChange(false); props.onUninstall(); }}>{t('plugins.action.uninstall')}</button>
          </footer>
        </div>
      </ModalDialog>
    </article>
  );
}

function updateMap<K, V>(source: ReadonlyMap<K, V>, key: K, value: V | undefined): Map<K, V> {
  const next = new Map(source);
  if (value === undefined) next.delete(key);
  else next.set(key, value);
  return next;
}

function updateCountMap<K>(source: ReadonlyMap<K, number>, key: K, delta: number): Map<K, number> {
  const next = new Map(source);
  const count = (next.get(key) ?? 0) + delta;
  if (count <= 0) next.delete(key);
  else next.set(key, count);
  return next;
}

export function PluginManagementPage(): React.JSX.Element {
  const t = useT();
  const locale = useDashboardLocale();
  const [payload, setPayload] = useState<PluginManagementPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busyPluginCounts, setBusyPluginCounts] = useState<Map<string, number>>(() => new Map());
  const [pendingToggles, setPendingToggles] = useState<Map<string, boolean>>(() => new Map());
  const [pendingPins, setPendingPins] = useState<Map<string, boolean>>(() => new Map());
  const [feedback, setFeedback] = useState<PluginFeedback | null>(null);
  const [view, setView] = useState<'installed' | 'discover'>(() => {
    const hash = globalThis.location?.hash ?? '';
    return hash.includes('view=discover') || hash.includes('view=market') ? 'discover' : 'installed';
  });
  const [query, setQuery] = useState('');
  const [source, setSource] = useState<'all' | InstalledPluginSourceKind>('all');
  const [catalog, setCatalog] = useState<{ items: PluginMarketEntry[]; stale: boolean; available: boolean } | null>(null);
  const [catalogError, setCatalogError] = useState('');
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [selected, setSelected] = useState<PluginMarketEntry | null>(null);
  const [plan, setPlan] = useState<PluginInstallPlan | null>(null);
  const [remove, setRemove] = useState<ManagedPlugin | null>(null);
  const [operation, setOperation] = useState('');
  const [notice, setNotice] = useState<PluginNotice | null>(null);
  const operationRef = useRef(false);
  const mountedRef = useRef(true);
  const payloadGuardRef = useRef(createRequestEpochGuard());
  const loadGuardRef = useRef(createRequestEpochGuard());
  const catalogGuardRef = useRef(createRequestEpochGuard());
  const pendingToggleEpochsRef = useRef(new Map<string, number>());
  const pendingPinEpochsRef = useRef(new Map<string, number>());
  const [expandedPluginId, setExpandedPluginId] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    const payloadGuard = payloadGuardRef.current;
    const loadGuard = loadGuardRef.current;
    const catalogGuard = catalogGuardRef.current;
    return () => {
      mountedRef.current = false;
      payloadGuard.invalidate();
      loadGuard.invalidate();
      catalogGuard.invalidate();
    };
  }, []);

  const marketRequest = useCallback(async (action: string, body: unknown) => {
    const response = await fetch(`/api/plugins/market/${action}`, {
      method: 'POST',
      headers: pluginWriteHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
    });
    return readPluginApiJson(response, { checkOkField: true });
  }, []);
  const loadCatalog = useCallback(async (force = false) => {
    const epoch = catalogGuardRef.current.begin();
    setCatalogLoading(true);
    setCatalogError('');
    try {
      const result = force ? await marketRequest('refresh', {}) : await (async () => {
        const response = await fetch('/api/plugins/market');
        return readPluginApiJson(response);
      })();
      if (!catalogGuardRef.current.isCurrent(epoch)) return;
      setCatalog(result);
    } catch (err) {
      if (!catalogGuardRef.current.isCurrent(epoch)) return;
      setCatalogError(err instanceof Error ? err.message : translateUi('plugins.catalogUnavailable'));
    } finally {
      if (catalogGuardRef.current.isCurrent(epoch)) {
        setCatalogLoading(false);
      }
    }
  }, [marketRequest]);

  const load = useCallback(async (): Promise<PluginManagementPayload | null> => {
    const loadEpoch = loadGuardRef.current.begin();
    const payloadEpoch = payloadGuardRef.current.begin();
    setRefreshing(true);
    setError(null);
    try {
      const next = await fetchPluginManagement();
      if (!payloadGuardRef.current.isCurrent(payloadEpoch)) return null;
      setPayload(next);
      return next;
    } catch (err) {
      if (!loadGuardRef.current.isCurrent(loadEpoch) || !payloadGuardRef.current.isCurrent(payloadEpoch)) {
        return null;
      }
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      if (loadGuardRef.current.isCurrent(loadEpoch)) {
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { void loadCatalog(); }, [loadCatalog]);
  useEffect(() => {
    if (!expandedPluginId || view !== 'installed' || typeof document === 'undefined' || typeof CSS === 'undefined') return;
    const card = document.querySelector<HTMLElement>(`[data-plugin-card="${CSS.escape(expandedPluginId)}"]`);
    card?.scrollIntoView?.({ block: 'nearest' });
  }, [expandedPluginId, view]);

  const perform = useCallback(async (label: string, action: () => Promise<void>) => {
    if (operationRef.current) return;
    operationRef.current = true;
    setOperation(label);
    setNotice(null);
    try { await action(); }
    catch (err) {
      if (mountedRef.current) {
        setFeedback({
          title: translateUi('plugins.feedback.opIncomplete'),
          message: err instanceof Error ? err.message : translateUi('plugins.feedback.opIncompleteFallback'),
        });
      }
    }
    finally {
      operationRef.current = false;
      if (mountedRef.current) setOperation('');
    }
  }, []);
  const prepare = (entry: PluginMarketEntry, checkInstalled = false) => void perform(t('plugins.op.checkingVersion'), async () => {
    const result = await marketRequest('prepare', { id: entry.id, ...(checkInstalled ? { checkInstalled: true } : {}) });
    if (!mountedRef.current) return;
    setSelected(null);
    if (checkInstalled && typeof result.currentVersion === 'string') {
      const entryText = resolveMarketEntryText(entry, ui.locale);
      setNotice({ message: translateUi('plugins.notice.alreadyLatest', { name: entryText.displayName, version: result.currentVersion }) });
      return;
    }
    setPlan(result.plan);
  });

  const adjustPluginBusy = useCallback((pluginId: string, delta: number) => {
    setBusyPluginCounts(current => updateCountMap(current, pluginId, delta));
  }, []);

  const handleToggle = useCallback(async (pluginId: string, scope: string, enabled: boolean) => {
    const key = toggleKey(pluginId, scope);
    const payloadEpoch = payloadGuardRef.current.begin();
    pendingToggleEpochsRef.current.set(key, payloadEpoch);
    setPendingToggles(current => updateMap(current, key, enabled));
    adjustPluginBusy(pluginId, 1);
    try {
      const next = await putPluginToggle(pluginId, enabled, scope);
      if (payloadGuardRef.current.isCurrent(payloadEpoch)) {
        setPayload(next);
      }
    } catch (err) {
      if (mountedRef.current) {
        setFeedback({
          title: enabled ? translateUi('plugins.feedback.enableFailed') : translateUi('plugins.feedback.disableFailed'),
          message: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      if (mountedRef.current) {
        if (pendingToggleEpochsRef.current.get(key) === payloadEpoch) {
          pendingToggleEpochsRef.current.delete(key);
          setPendingToggles(current => updateMap(current, key, undefined));
        }
        adjustPluginBusy(pluginId, -1);
      }
    }
  }, [adjustPluginBusy]);

  const handlePin = useCallback(async (pluginId: string, pinned: boolean) => {
    const payloadEpoch = payloadGuardRef.current.begin();
    pendingPinEpochsRef.current.set(pluginId, payloadEpoch);
    setPendingPins(current => updateMap(current, pluginId, pinned));
    adjustPluginBusy(pluginId, 1);
    try {
      const next = await putPluginPin(pluginId, pinned);
      if (payloadGuardRef.current.isCurrent(payloadEpoch)) {
        setPayload(next);
      }
      if (mountedRef.current) {
        globalThis.window?.dispatchEvent?.(new Event(PLUGIN_PINS_CHANGED_EVENT));
      }
    } catch (err) {
      if (mountedRef.current) {
        setFeedback({ title: translateUi('plugins.feedback.pinFailed'), message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      if (mountedRef.current) {
        if (pendingPinEpochsRef.current.get(pluginId) === payloadEpoch) {
          pendingPinEpochsRef.current.delete(pluginId);
          setPendingPins(current => updateMap(current, pluginId, undefined));
        }
        adjustPluginBusy(pluginId, -1);
      }
    }
  }, [adjustPluginBusy]);

  const handleServiceAction = useCallback(async (pluginId: string, action: PluginServiceAction) => {
    const payloadEpoch = payloadGuardRef.current.begin();
    adjustPluginBusy(pluginId, 1);
    try {
      const next = await postServiceAction(pluginId, action);
      if (payloadGuardRef.current.isCurrent(payloadEpoch)) {
        setPayload(next);
      }
    } catch (err) {
      if (mountedRef.current) {
        setFeedback({ title: translateUi('plugins.feedback.serviceFailed'), message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      if (mountedRef.current) {
        adjustPluginBusy(pluginId, -1);
      }
    }
  }, [adjustPluginBusy]);

  if (!payload && !error) return <section className="page"><div className="empty">{t('plugins.loading')}</div></section>;
  if (!payload) {
    return <section className="page"><div className="bd-card empty">{t('plugins.loadFailed', { error: error ?? '' })}</div></section>;
  }

  const enabledGlobalCount = payload.plugins.filter(plugin => pluginEnabledInScope(plugin, 'global', pendingToggles)).length;
  const search = query.trim().toLocaleLowerCase();
  const matches = (...values: Array<string | undefined>) => values.join(' ').toLocaleLowerCase().includes(search);
  const installed = payload.plugins.filter(plugin => {
    const marketEntry = catalog?.items.find(entry => entry.id === plugin.id);
    const localized = resolveInstalledPluginText(plugin, marketEntry, locale);
    return (
      matches(
        plugin.id,
        plugin.displayName,
        localized.displayName,
        plugin.packageName,
        plugin.description,
        localized.description,
        plugin.audience,
      )
      && (source === 'all' || classifyInstalledPluginSource(plugin) === source)
    );
  });
  const discovered = (catalog?.items ?? []).filter(entry => {
    const localized = resolveMarketEntryText(entry, locale);
    const categoryLabels = entry.categories.map(cat => localizePluginCategory(cat, t));
    return matches(
      entry.id,
      entry.displayName,
      localized.displayName,
      entry.description,
      localized.description,
      entry.package,
      ...entry.categories,
      ...categoryLabels,
    );
  });
  const openInstalled = (id: string) => {
    setSelected(null);
    setView('installed');
    setQuery('');
    setSource('all');
    setExpandedPluginId(id);
  };
  const planEntry = plan ? catalog?.items.find(entry => entry.id === plan.id) : undefined;
  const planOfficial = !!plan && !!planEntry
    && planEntry.id === plan.id
    && planEntry.package === plan.packageName
    && isOfficialMarketPlugin(planEntry);
  const selectedExisting = selected ? payload.plugins.find(item => item.id === selected.id) : undefined;
  const selectedText = selected ? resolveMarketEntryText(selected, locale) : undefined;
  const removeMarketEntry = remove ? catalog?.items.find(entry => entry.id === remove.id) : undefined;
  const removeDisplayName = remove ? resolveInstalledPluginText(remove, removeMarketEntry, locale).displayName : '';
  return (
    <section className="page plugin-management-page plugin-market-page" data-native-plugin-center>
      <div className="page-heading">
        <div>
          <h1>{t('plugins.title')}</h1>
          <p>{t('plugins.subtitle', { installed: payload.plugins.length, enabled: enabledGlobalCount })}</p>
        </div>
        <div className="plugin-heading-actions">
          <RefreshIconButton label={t('plugins.refresh')} data-plugin-refresh disabled={refreshing || catalogLoading || !!operation} busy={refreshing || catalogLoading} onClick={() => { void load(); void loadCatalog(true); }} />
        </div>
      </div>
      <div className="plugin-store-toolbar">
        <div className="plugin-store-tabs" role="tablist" aria-label={t('plugins.viewTabsAria')}>
          <button type="button" role="tab" data-plugin-view="installed" aria-selected={view === 'installed'} className={view === 'installed' ? 'is-active' : ''} onClick={() => setView('installed')}>{t('plugins.tab.installed')} <span>{payload.plugins.length}</span></button>
          <button type="button" role="tab" data-plugin-view="market" aria-selected={view === 'discover'} className={view === 'discover' ? 'is-active' : ''} onClick={() => setView('discover')}>{t('plugins.tab.market')}{catalog?.items.length ? <span>{catalog.items.length}</span> : null}</button>
        </div>
        <input type="search" aria-label={t('plugins.searchPlaceholder')} placeholder={t('plugins.searchPlaceholder')} value={query} onChange={event => setQuery(event.currentTarget.value)} />
        {view === 'installed' ? <select aria-label={t('plugins.sourceFilterAria')} value={source} onChange={event => setSource(event.currentTarget.value as 'all' | InstalledPluginSourceKind)}>
          <option value="all">{t('plugins.source.all')}</option>
          <option value="local">{t('plugins.source.local')}</option>
          <option value="npm">{t('plugins.source.npm')}</option>
          <option value="github-release">{t('plugins.source.githubRelease')}</option>
        </select> : <a className="plugin-link" href="https://github.com/botmux-ai/plugin-market" target="_blank" rel="noreferrer">{t('plugins.catalogLink')}</a>}
      </div>
      {error ? <div className="plugin-warning" role="alert">{error}</div> : null}
      {operation || notice ? (
        <div className="plugin-store-notice" role="status" data-plugin-notice>
          <span>{operation || notice?.message}</span>
          {!operation && notice?.pluginId ? (
            <div className="plugin-store-notice-actions">
              <button
                type="button"
                className="btn-link primary"
                data-plugin-notice-open={notice.pluginId}
                onClick={() => openInstalled(notice.pluginId!)}
              >
                {t('plugins.action.openManage')}
              </button>
              {notice.dashboardRoute ? (
                <a
                  className="btn-link"
                  data-plugin-notice-settings={notice.pluginId}
                  href={notice.dashboardRoute}
                >
                  {t('plugins.action.openConfig')}
                </a>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {view === 'installed' ? (
        <div className="plugin-store-grid">
          {installed.map(plugin => (
            <PluginCard
              key={plugin.id}
              plugin={plugin}
              bots={payload.bots}
              pendingToggles={pendingToggles}
              pendingPin={pendingPins.get(plugin.id)}
              busy={(busyPluginCounts.get(plugin.id) ?? 0) > 0 || !!operation}
              expanded={expandedPluginId === plugin.id}
              onExpandedChange={open => setExpandedPluginId(open ? plugin.id : null)}
              onToggle={(scope, enabled) => void handleToggle(plugin.id, scope, enabled)}
              onPin={pinned => void handlePin(plugin.id, pinned)}
              onServiceAction={action => void handleServiceAction(plugin.id, action)}
              marketEntry={catalog?.items.find(entry => entry.id === plugin.id)}
              onPrepare={() => { const entry = catalog?.items.find(item => item.id === plugin.id); if (entry) prepare(entry, true); }}
              onUninstall={() => setRemove(plugin)}
            />
          ))}
          {installed.length === 0 ? <div className="plugin-empty-state">{t('plugins.emptyInstalled')}</div> : null}
        </div>
      ) : <>
        {catalogError || catalog?.stale ? <div className="plugin-warning" role="alert">{catalogError || (catalog?.available ? t('plugins.catalogStaleWithCache') : t('plugins.catalogUnreachable'))}</div> : null}
        <div className="plugin-store-grid">
          {discovered.map(entry => {
            const existing = payload.plugins.find(item => item.id === entry.id);
            const official = isOfficialMarketPlugin(entry);
            const entryText = resolveMarketEntryText(entry, locale);
            const localizedCategories = entry.categories.map(category => localizePluginCategory(category, t));
            return <article className="bd-card plugin-store-card" key={entry.id} data-market-plugin={entry.id}>
              <header className="plugin-card-head"><div className="plugin-title-block">
                <div className="plugin-title-row">
                  <h2>{entryText.displayName}</h2>
                  {official ? <span className="plugin-official-badge" data-official-badge={entry.id}>{t('plugins.badge.official')}</span> : null}
                  {existing ? <span className="plugin-status plugin-status-ok">{t('plugins.badge.installed')}</span> : null}
                </div>
                <p className="plugin-store-package">{entry.package}</p>
              </div></header>
              <p className="plugin-store-description">{entryText.description}</p>
              <div className="plugin-store-tags"><Tags values={localizedCategories} /></div>
              <footer className="plugin-store-footer">
                <span className="plugin-muted" data-market-source={entry.id}>{marketEntrySourceLabel(entry)}</span>
                <div className="plugin-store-card-actions">
                  <button type="button" className="btn-link" data-market-detail={entry.id} disabled={!!operation} onClick={() => setSelected(entry)}>{t('plugins.action.detail')}</button>
                  {existing ? (
                    <>
                      <button type="button" className="btn-link" data-market-manage={entry.id} disabled={!!operation} onClick={() => openInstalled(entry.id)}>{t('plugins.action.manage')}</button>
                      {existing.packageName === entry.package ? (
                        <button type="button" className="btn-link" data-market-update={entry.id} disabled={!!operation} onClick={() => prepare(entry, true)}>{t('plugins.action.checkUpdate')}</button>
                      ) : null}
                    </>
                  ) : (
                    <button type="button" className="btn-link primary" data-market-install={entry.id} disabled={!!operation} onClick={() => prepare(entry)}>{t('plugins.action.install')}</button>
                  )}
                </div>
              </footer>
            </article>;
          })}
          {catalogLoading && !catalog ? <div className="plugin-empty-state">{t('plugins.catalogLoading')}</div> : null}
          {catalog && !catalogLoading && discovered.length === 0 ? <div className="plugin-empty-state">{t('plugins.emptyMarket')}</div> : null}
        </div>
      </>}
      <ModalDialog open={!!selected} onClose={() => setSelected(null)} className="plugin-store-dialog" aria-label={selectedText?.displayName || t('plugins.detail.defaultTitle')}>
        {selected && selectedText ? <>
          <header className="plugin-store-dialog-head">
            <div>
              <div className="plugin-store-dialog-title-row">
                <h2>{selectedText.displayName}</h2>
                {isOfficialMarketPlugin(selected) ? <span className="plugin-official-badge">{t('plugins.badge.official')}</span> : null}
              </div>
              <p className="plugin-muted">{selected.package}</p>
            </div>
            <button type="button" className="btn-link plugin-store-close" aria-label={t('plugins.action.close')} onClick={() => setSelected(null)}>×</button>
          </header>
          <div className="plugin-store-dialog-body">
            <p>{selectedText.description}</p><Tags values={selected.categories.map(category => localizePluginCategory(category, t))} />
            <InfoRows rows={[
              { label: t('plugins.meta.compatibility'), content: selected.compatibility.botmux },
              {
                label: t('plugins.meta.distribution'),
                content: selected.distribution?.type === 'github-release'
                  ? <>{t('plugins.source.githubRelease')} (<InlineCode>{selected.distribution.repo}</InlineCode>)</>
                  : 'npm',
              },
              {
                label: t('plugins.meta.catalogOwnership'),
                content: isOfficialMarketPlugin(selected) ? t('plugins.ownership.official') : t('plugins.ownership.community'),
              },
            ]} />
            <div className="plugin-action-links"><a className="btn-link" href={selected.docs || selected.repo} target="_blank" rel="noreferrer">{t('plugins.action.docs')}</a><a className="btn-link" href={selected.repo} target="_blank" rel="noreferrer">{t('plugins.action.sourceCode')}</a></div>
          </div>
          <footer className="plugin-store-dialog-foot">
            {selectedExisting ? (
              <>
                {selectedExisting.packageName === selected.package ? (
                  <button type="button" className="btn-link" disabled={!!operation} onClick={() => prepare(selected, true)}>{t('plugins.action.checkUpdate')}</button>
                ) : null}
                <button type="button" className="btn-link primary" onClick={() => openInstalled(selected.id)}>{t('plugins.action.manageInstalled')}</button>
              </>
            ) : (
              <button type="button" className="btn-link primary" disabled={!!operation} onClick={() => prepare(selected)}>{operation || t('plugins.action.installPlugin')}</button>
            )}
          </footer>
        </> : null}
      </ModalDialog>
      <ModalDialog open={!!plan} onRequestClose={() => { if (!operation) setPlan(null); }} onClose={() => { if (!operation) setPlan(null); }} backdropClose={false} className="plugin-store-dialog" aria-label={t('plugins.confirmInstall.title')}>
        {plan ? <>
          <header className="plugin-store-dialog-head">
            <div className="plugin-store-dialog-title-row">
              <h2>{t('plugins.confirmInstall.title')}</h2>
              {planOfficial ? <span className="plugin-official-badge">{t('plugins.badge.official')}</span> : null}
            </div>
          </header>
          <div className="plugin-store-dialog-body">
            <InfoRows rows={[
              { label: t('plugins.meta.package'), content: plan.packageName },
              { label: t('plugins.meta.fixedVersion'), content: plan.version },
              { label: t('plugins.meta.installSource'), content: installPlanSourceLabel(plan) },
              { label: t('plugins.meta.sha512'), content: <code className="plugin-store-integrity">{plan.integrity}</code> },
            ]} />
            <div className="plugin-warning">
              {planOfficial
                ? t('plugins.confirmInstall.officialWarning')
                : t('plugins.confirmInstall.communityWarning')}
            </div>
          </div>
          <footer className="plugin-store-dialog-foot">
            <button type="button" className="btn-link" disabled={!!operation} onClick={() => setPlan(null)}>{t('plugins.action.cancel')}</button>
            <button type="button" className="btn-link primary" data-market-confirm-install disabled={!!operation} onClick={() => void perform(t('plugins.op.installing'), async () => {
              await marketRequest('install', { nonce: plan.nonce, confirm: true });
              if (!mountedRef.current) return;
              const installedId = plan.id;
              const installedVersion = plan.version;
              const fallbackName = planEntry ? resolveMarketEntryText(planEntry, ui.locale).displayName : installedId;
              setPlan(null);
              const refreshed = await load();
              if (!mountedRef.current) return;
              const installedRecord = refreshed?.plugins.find(item => item.id === installedId);
              const displayName = installedRecord
                ? resolveInstalledPluginText(installedRecord, planEntry, ui.locale).displayName
                : fallbackName;
              setNotice({
                message: translateUi('plugins.notice.installed', { name: displayName, version: installedVersion }),
                pluginId: installedRecord?.id,
                dashboardRoute: installedRecord?.dashboard?.[0]?.route,
              });
            })}>{operation || t('plugins.action.trustAndInstall')}</button>
          </footer>
        </> : null}
      </ModalDialog>
      <ModalDialog open={!!remove} onRequestClose={() => { if (!operation) setRemove(null); }} onClose={() => { if (!operation) setRemove(null); }} backdropClose={false} className="plugin-store-dialog" aria-label={t('plugins.confirmUninstall.aria')}>
        {remove ? <>
          <header className="plugin-store-dialog-head"><h2>{t('plugins.confirmUninstall.title', { name: removeDisplayName })}</h2></header>
          <div className="plugin-store-dialog-body"><p>{t('plugins.confirmUninstall.body')}</p><p className="plugin-muted">{remove.packageName}@{remove.version}</p></div>
          <footer className="plugin-store-dialog-foot">
            <button type="button" className="btn-link" disabled={!!operation} onClick={() => setRemove(null)}>{t('plugins.action.cancel')}</button>
            <button type="button" className="btn-link plugin-store-danger" disabled={!!operation} onClick={() => void perform(t('plugins.op.uninstalling'), async () => {
              await marketRequest('uninstall', { id: remove.id, packageName: remove.packageName, version: remove.version, expectedState: remove.stateHash, confirm: true });
              if (!mountedRef.current) return;
              setRemove(null);
              await load();
              if (!mountedRef.current) return;
              globalThis.window?.dispatchEvent?.(new Event(PLUGIN_PINS_CHANGED_EVENT));
              setNotice({ message: translateUi('plugins.notice.uninstalled') });
            })}>{operation || t('plugins.action.confirmUninstall')}</button>
          </footer>
        </> : null}
      </ModalDialog>
      <FeedbackDialog feedback={feedback} onClose={() => setFeedback(null)} />
    </section>
  );
}

const SERVICE_PROXY_PLUGIN_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const SERVICE_PROXY_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const SERVICE_PROXY_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SERVICE_PROXY_ENCODED_SEP_RE = /%(?:2f|5c)/i;

/**
 * Validate and normalize a plugin-relative path into a same-origin Dashboard
 * service proxy URL (`/api/plugins/<pluginId>/service...`). Rejects schemes,
 * protocol-relative URLs, backslashes, `#`, control chars, and `.`/`..` path
 * traversal segments while preserving raw query strings verbatim.
 */
export function resolvePluginServiceProxyUrl(pluginId: string, path: string): string {
  if (typeof pluginId !== 'string' || !SERVICE_PROXY_PLUGIN_ID_RE.test(pluginId)) {
    throw new TypeError('invalid_plugin_id');
  }
  if (typeof path !== 'string') {
    throw new TypeError('invalid_service_fetch_path');
  }
  if (path !== path.trim() || SERVICE_PROXY_CONTROL_RE.test(path) || path.includes('#')) {
    throw new TypeError('invalid_service_fetch_path');
  }
  if (
    SERVICE_PROXY_SCHEME_RE.test(path)
    || path.startsWith('//')
    || path.startsWith('\\')
    || path.startsWith('/\\')
  ) {
    throw new TypeError('invalid_service_fetch_path');
  }

  const queryIndex = path.indexOf('?');
  const pathPart = queryIndex >= 0 ? path.slice(0, queryIndex) : path;
  const queryPart = queryIndex >= 0 ? path.slice(queryIndex) : '';

  if (pathPart.includes('//') || pathPart.includes('\\')) {
    throw new TypeError('invalid_service_fetch_path');
  }

  let normalizedPath = '';
  if (pathPart === '' || pathPart === '/') {
    normalizedPath = pathPart;
  } else {
    const trimmedLeading = pathPart.startsWith('/') ? pathPart.slice(1) : pathPart;
    const hasTrailingSlash = trimmedLeading.endsWith('/');
    const body = hasTrailingSlash ? trimmedLeading.slice(0, -1) : trimmedLeading;
    const segments = body.length > 0 ? body.split('/') : [];
    for (const segment of segments) {
      if (!segment || segment === '.' || segment === '..' || SERVICE_PROXY_ENCODED_SEP_RE.test(segment)) {
        throw new TypeError('invalid_service_fetch_path');
      }
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        throw new TypeError('invalid_service_fetch_path');
      }
      if (
        decoded === '.'
        || decoded === '..'
        || decoded.includes('/')
        || decoded.includes('\\')
        || SERVICE_PROXY_CONTROL_RE.test(decoded)
      ) {
        throw new TypeError('invalid_service_fetch_path');
      }
    }
    normalizedPath = `/${trimmedLeading}`;
  }

  const prefix = `/api/plugins/${encodeURIComponent(pluginId)}/service`;
  const expectedPathname = `${prefix}${normalizedPath}`;
  const target = `${expectedPathname}${queryPart}`;
  const check = new URL(target, 'https://botmux.invalid');
  if (
    check.origin !== 'https://botmux.invalid'
    || (check.pathname !== prefix && !check.pathname.startsWith(`${prefix}/`))
    || check.pathname.split('/').length !== expectedPathname.split('/').length
    || check.pathname.endsWith('/') !== expectedPathname.endsWith('/')
  ) {
    throw new TypeError('invalid_service_fetch_path');
  }
  return target;
}

function buildServiceFetchHeaders(rawHeaders: HeadersInit | undefined): Headers {
  if (!rawHeaders) return new Headers();
  if (
    rawHeaders instanceof Headers
    || Array.isArray(rawHeaders)
    || (typeof rawHeaders === 'object' && typeof (rawHeaders as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function')
  ) {
    return new Headers(rawHeaders);
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value !== undefined) headers.set(key, String(value));
  }
  return headers;
}

export function createPluginDashboardApi(pluginId: string, fetchImpl?: typeof fetch) {
  const doFetch: typeof fetch = (input, init) => (fetchImpl ?? globalThis.fetch)(input, init);
  async function settings(method: 'GET' | 'PUT', value?: unknown) {
    const headers = method === 'PUT'
      ? pluginWriteHeaders({ 'content-type': 'application/json' })
      : { 'content-type': 'application/json' };
    const response = await doFetch(`/api/plugins/${encodeURIComponent(pluginId)}/settings`, {
      method,
      headers,
      ...(method === 'PUT' ? { body: JSON.stringify(value) } : {}),
    });
    return readPluginApiJson(response);
  }
  return {
    react: React,
    managementFeatures: { dialogBody: true },
    get locale(): DashboardLocale { return ui.locale; },
    getLocale(): DashboardLocale { return ui.locale; },
    onLocaleChange(listener: (locale: DashboardLocale) => void): () => void {
      let previous = ui.locale;
      return ui.on(() => {
        if (ui.locale === previous) return;
        previous = ui.locale;
        listener(ui.locale);
      });
    },
    getSettings: () => settings('GET'),
    saveSettings: (value: unknown) => settings('PUT', value),
    async serviceFetch(path: string, init?: RequestInit): Promise<Response> {
      const targetUrl = resolvePluginServiceProxyUrl(pluginId, path);
      const headers = buildServiceFetchHeaders(init?.headers);
      const csrfToken = readControlCsrfToken();
      if (csrfToken) {
        headers.set('x-botmux-csrf', csrfToken);
      } else {
        headers.delete('x-botmux-csrf');
      }
      return doFetch(targetUrl, {
        ...init,
        headers,
        credentials: 'same-origin',
        redirect: 'manual',
      });
    },
    async listBots() { return (await fetchPluginManagement(doFetch)).bots; },
    async getServiceStatus() {
      const payload = await fetchPluginManagement(doFetch);
      return payload.plugins.find(plugin => plugin.id === pluginId)?.serviceReport;
    },
    async startService() {
      return postServiceAction(pluginId, 'start', doFetch);
    },
    async stopService() {
      return postServiceAction(pluginId, 'stop', doFetch);
    },
    async restartService() {
      return postServiceAction(pluginId, 'restart', doFetch);
    },
  };
}

function pluginDashboardApi(pluginId: string) {
  return createPluginDashboardApi(pluginId);
}

export function PluginDashboardRoute(props: {
  hash: string;
  loadModule?: (url: string) => Promise<unknown>;
}): React.JSX.Element {
  const t = useT();
  const [entry, setEntry] = useState<DashboardPluginEntry | null>(null);
  const [Component, setComponent] = useState<PluginDashboardComponent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadGuardRef = useRef(createRequestEpochGuard());

  useEffect(() => {
    const guard = loadGuardRef.current;
    const epoch = guard.begin();
    setEntry(null);
    setComponent(null);
    setError(null);
    const loader = props.loadModule ?? defaultLoadPluginModule;
    void (async () => {
      try {
        const entries = await fetchPluginEntries();
        if (!guard.isCurrent(epoch)) return;
        const matched = entries.find(item => (
          props.hash === item.route
          || props.hash.startsWith(`${item.route}/`)
          || props.hash.startsWith(`${item.route}?`)
        ));
        if (!matched) throw new Error(`Plugin page not found: ${props.hash}`);
        const moduleUrl = resolveSameOriginPluginModuleUrl(matched.url, globalThis.location?.href ?? '');
        const mod = await loader(moduleUrl) as { default?: unknown } | null | undefined;
        if (!guard.isCurrent(epoch)) return;
        if (typeof mod?.default !== 'function') throw new Error('plugin_dashboard_default_export_not_function');
        setEntry(matched);
        setComponent(() => mod.default as PluginDashboardComponent);
      } catch (err) {
        if (!guard.isCurrent(epoch)) return;
        if (err instanceof PluginModuleOriginError) {
          setError(translateUi('plugins.surface.sameOriginRequired'));
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => { guard.invalidate(); };
  }, [props.hash, props.loadModule]);

  const api = useMemo(() => entry ? pluginDashboardApi(entry.pluginId) : null, [entry]);
  if (error) return <section className="page"><div className="bd-card empty">{t('plugins.dashboard.loadFailed', { error })}</div></section>;
  if (!entry || !Component || !api) return <section className="page"><div className="empty">{t('plugins.dashboard.loading')}</div></section>;
  const title = entry.displayName || entry.pluginId;
  return (
    <section className="page plugin-page">
      <div className="plugin-dashboard-shell">
        <div className="plugin-dashboard-toolbar">
          <a className="btn-link plugin-dashboard-back" href="#/plugins">{t('plugins.dashboard.back')}</a>
        </div>
        <div className="page-heading plugin-dashboard-heading">
          <div>
            <p className="plugin-dashboard-kicker">{t('plugins.dashboard.kicker')}</p>
            <h1>{title}</h1>
            <p><code>{entry.pluginId}</code><span>/</span><code>{entry.id}</code></p>
          </div>
        </div>
        <div className="plugin-dashboard-content" data-plugin-dashboard-root>
          <Component pluginId={entry.pluginId} api={api} />
        </div>
      </div>
    </section>
  );
}

function PluginRoutePage(): React.JSX.Element {
  const hash = location.hash || '#/plugins';
  if (hash === '#/plugins' || hash.startsWith('#/plugins?')) return <PluginManagementPage />;
  return <PluginDashboardRoute hash={hash} />;
}

export function renderPluginPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <PluginRoutePage />);
}

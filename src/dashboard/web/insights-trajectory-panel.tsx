import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { controlCsrfHeaders } from './control-csrf.js';
import { requestJson, sendJson } from './dashboard-api.js';
import { LoadingState } from './dashboard-components.js';
import { useDashboardLocale } from './react-hooks.js';
import type {
  TrajectoryMessage,
  TrajectorySearchResult,
  TrajectorySessionDetail,
  TrajectorySessionSummary,
} from '../../services/insight/agentsview-reader.js';

const AGENT_STYLES: Record<string, { label: string; color: string; bg: string }> = {
  'deepseek-harness': { label: 'DSH', color: '#2563eb', bg: 'rgba(37, 99, 235, 0.14)' },
  'antigravity-cli': { label: 'Antigravity', color: '#7c3aed', bg: 'rgba(124, 58, 237, 0.14)' },
  omp: { label: 'OhMyPi', color: '#0891b2', bg: 'rgba(8, 145, 178, 0.14)' },
  traex: { label: 'TraeX', color: '#059669', bg: 'rgba(5, 150, 105, 0.14)' },
  pi: { label: 'Pi', color: '#d97706', bg: 'rgba(217, 119, 6, 0.14)' },
  claude: { label: 'Claude', color: '#ea580c', bg: 'rgba(234, 88, 12, 0.14)' },
  codex: { label: 'Codex', color: '#16a34a', bg: 'rgba(22, 163, 74, 0.14)' },
};

const GRADE_STYLES: Record<string, { fg: string; bg: string }> = {
  A: { fg: '#16a34a', bg: 'rgba(22, 163, 74, 0.14)' },
  B: { fg: '#0284c7', bg: 'rgba(2, 132, 199, 0.14)' },
  C: { fg: '#d97706', bg: 'rgba(217, 119, 6, 0.14)' },
  D: { fg: '#ea580c', bg: 'rgba(234, 88, 12, 0.14)' },
  F: { fg: '#dc2626', bg: 'rgba(220, 38, 38, 0.14)' },
};

function fmtTokens(n?: number | null): string {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtRelative(iso: string | null | undefined, isEn: boolean): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diff = Math.max(0, Date.now() - ts);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return isEn ? 'just now' : '刚刚';
  if (min < 60) return isEn ? `${min}m ago` : `${min}m 前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return isEn ? `${hr}h ago` : `${hr}h 前`;
  const day = Math.floor(hr / 24);
  if (day < 30) return isEn ? `${day}d ago` : `${day}d 前`;
  return new Date(ts).toLocaleDateString(isEn ? 'en-US' : 'zh-CN');
}

function fmtTime(iso: string | null | undefined, isEn: boolean): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleString(isEn ? 'en-US' : 'zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function fmtDuration(startIso?: string | null, endIso?: string | null): string {
  if (!startIso || !endIso) return '-';
  const ms = Date.parse(endIso) - Date.parse(startIso);
  if (!Number.isFinite(ms) || ms < 0) return '-';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

function splitUserPrompt(content: string): { clean: string; hasWrapper: boolean; raw: string } {
  const raw = content || '';
  const m = /<user_message>\s*([\s\S]*?)\s*<\/user_message>/.exec(raw);
  if (m && m[1]?.trim()) return { clean: m[1].trim(), hasWrapper: true, raw };
  const pm = /<persona-context\b[^>]*>[\s\S]*?<\/persona-context>\s*([\s\S]*)$/.exec(raw);
  if (pm && pm[1]?.trim()) return { clean: pm[1].trim(), hasWrapper: true, raw };
  if (raw.includes('<botmux_routing>') || raw.includes('<botmux_identity>') || raw.includes('<role ')) {
    const stripped = raw
      .replace(/<botmux_routing>[\s\S]*?<\/botmux_routing>/g, '')
      .replace(/<botmux_builtin_skills>[\s\S]*?<\/botmux_builtin_skills>/g, '')
      .replace(/<botmux_skills[\s\S]*?<\/botmux_skills>/g, '')
      .replace(/<identity>[\s\S]*?<\/identity>/g, '')
      .replace(/<role\b[^>]*>[\s\S]*?<\/role>/g, '')
      .replace(/<botmux_identity>[\s\S]*?<\/botmux_identity>/g, '')
      .replace(/<available_bots\b[^>]*>[\s\S]*?<\/available_bots>/g, '')
      .replace(/<session_id>[\s\S]*?<\/session_id>/g, '')
      .replace(/<botmux_formatting>[\s\S]*?<\/botmux_formatting>/g, '')
      .replace(/<sender\b[^>]*\/>/g, '')
      .replace(/<mentions>[\s\S]*?<\/mentions>/g, '')
      .replace(/<message_location\b[^>]*\/>/g, '')
      .replace(/<botmux_reminder>[\s\S]*?<\/botmux_reminder>/g, '')
      .trim();
    if (stripped) return { clean: stripped, hasWrapper: true, raw };
  }
  return { clean: raw, hasWrapper: false, raw };
}

function prettyJson(raw?: string | null): string {
  if (!raw) return '';
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function previewToolArgs(inputJson?: string | null): string {
  if (!inputJson) return '';
  try {
    const obj = JSON.parse(inputJson) as Record<string, unknown>;
    const val = obj.CommandLine ?? obj.command ?? obj.cmd ?? obj.Path ?? obj.path
      ?? obj.file_path ?? obj.query ?? obj.description ?? obj.toolSummary;
    if (typeof val === 'string' && val.trim()) {
      const s = val.replace(/\s+/g, ' ').trim();
      return s.length > 90 ? `${s.slice(0, 89)}…` : s;
    }
  } catch {
    // ignore
  }
  const s = inputJson.replace(/\s+/g, ' ').trim();
  return s.length > 80 ? `${s.slice(0, 79)}…` : s;
}

const SURFACE = 'var(--surface, #0f1117)';
const SURFACE_MUTED = 'var(--surface-muted, rgba(148, 163, 184, 0.08))';
const BORDER = 'var(--border, rgba(148, 163, 184, 0.22))';
const TEXT_MAIN = 'var(--text, inherit)';
const TEXT_MUTED = 'var(--muted, #94a3b8)';
const ACCENT = 'var(--accent, #6366f1)';
const ACCENT_SOFT = 'var(--accent-soft, rgba(99, 102, 241, 0.16))';

const PILL = (fg: string, bg: string): CSSProperties => ({
  display: 'inline-flex',
  alignItems: 'center',
  padding: '1px 7px',
  borderRadius: '999px',
  fontSize: '11px',
  fontWeight: 600,
  color: fg,
  background: bg,
  whiteSpace: 'nowrap',
});

const BTN = (active = false): CSSProperties => ({
  padding: '4px 10px',
  borderRadius: '6px',
  border: `1px solid ${active ? ACCENT : BORDER}`,
  background: active ? ACCENT_SOFT : SURFACE_MUTED,
  color: active ? ACCENT : TEXT_MAIN,
  cursor: 'pointer',
  fontSize: '12px',
  fontWeight: 500,
  whiteSpace: 'nowrap',
});

function AgentBadge({ agent }: { agent: string }) {
  const cfg = AGENT_STYLES[agent] ?? { label: agent || 'unknown', color: '#64748b', bg: 'rgba(100, 116, 139, 0.14)' };
  return <span style={PILL(cfg.color, cfg.bg)}>{cfg.label}</span>;
}

function GradeBadge({ grade, isEn }: { grade?: string | null; isEn: boolean }) {
  if (!grade) return null;
  const cfg = GRADE_STYLES[grade] ?? { fg: '#64748b', bg: 'rgba(100, 116, 139, 0.14)' };
  return <span style={PILL(cfg.fg, cfg.bg)} title={isEn ? `Health grade ${grade}` : `健康评级 ${grade}`}>{grade}</span>;
}

function TrajectoryMessageCard({
  m,
  isEn,
  focusedMode,
  expandAllThinking,
  expandAllTools,
  expandedKeys,
  onToggle,
}: {
  m: TrajectoryMessage;
  isEn: boolean;
  focusedMode: boolean;
  expandAllThinking: boolean;
  expandAllTools: boolean;
  expandedKeys: Record<string, boolean>;
  onToggle: (key: string) => void;
}) {
  const isUser = m.role === 'user';
  const isSys = m.isSystem || m.role === 'system';
  const borderCol = isSys ? '#64748b' : isUser ? '#3b82f6' : '#10b981';

  if (isSys) {
    const sysKey = `sys-${m.id}`;
    const open = Boolean(expandedKeys[sysKey]);
    return (
      <div style={{ borderLeft: `3px solid ${borderCol}`, padding: '6px 10px', marginBottom: '8px', background: SURFACE_MUTED, borderRadius: '0 6px 6px 0' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', cursor: 'pointer', color: TEXT_MUTED, fontSize: '12px' }} onClick={() => onToggle(sysKey)}>
          <span>{open ? '▼' : '▶'} System ({m.sourceType || 'system'}) · {m.content.length} chars</span>
          <span>{fmtTime(m.timestamp, isEn)}</span>
        </div>
        {open ? (
          <pre style={{ marginTop: '6px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '11.5px', color: TEXT_MAIN, maxHeight: '320px', overflow: 'auto', background: SURFACE, border: `1px solid ${BORDER}`, padding: '8px', borderRadius: '6px' }}>
            {m.content}
          </pre>
        ) : null}
      </div>
    );
  }

  const thinkKey = `think-${m.id}`;
  const showThink = expandAllThinking || Boolean(expandedKeys[thinkKey]);
  const userParts = isUser ? splitUserPrompt(m.content) : null;
  const rawKey = `raw-${m.id}`;
  const showRawUser = Boolean(expandedKeys[rawKey]);
  const longKey = `long-${m.id}`;
  const expandedLong = Boolean(expandedKeys[longKey]);

  return (
    <div
      style={{
        borderLeft: `3px solid ${borderCol}`,
        padding: '10px 12px',
        marginBottom: '10px',
        background: isUser ? 'rgba(59,130,246,0.06)' : SURFACE_MUTED,
        borderRadius: '0 8px 8px 0',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px', gap: '8px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <strong style={{ color: isUser ? '#2563eb' : '#059669', fontSize: '12px' }}>{isUser ? 'User' : 'Assistant'}</strong>
          <span style={{ color: TEXT_MUTED, fontSize: '11px' }}>#{m.ordinal}</span>
          {m.model ? <span style={PILL(TEXT_MUTED, 'rgba(148,163,184,0.14)')}>{m.model}</span> : null}
          {m.contextTokens > 0 ? <span style={{ color: TEXT_MUTED, fontSize: '11px' }}>ctx {fmtTokens(m.contextTokens)}</span> : null}
          {m.outputTokens > 0 ? <span style={{ color: TEXT_MUTED, fontSize: '11px' }}>out {fmtTokens(m.outputTokens)}</span> : null}
        </div>
        <span style={{ color: TEXT_MUTED, fontSize: '11px' }}>{fmtTime(m.timestamp, isEn)}</span>
      </div>

      {m.thinkingText && !focusedMode ? (
        <div style={{ marginBottom: '8px', borderRadius: '6px', border: '1px solid rgba(139,92,246,0.34)', background: 'rgba(139,92,246,0.08)', padding: '6px 10px' }}>
          <div style={{ cursor: 'pointer', color: '#8b5cf6', fontSize: '12px', fontWeight: 500, display: 'flex', justifyContent: 'space-between', gap: '8px' }} onClick={() => onToggle(thinkKey)}>
            <span style={{ whiteSpace: 'nowrap' }}>{showThink ? '▼' : '▶'} Thinking · {m.thinkingText.length} chars</span>
            {!showThink ? (
              <span style={{ color: TEXT_MUTED, fontWeight: 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {m.thinkingText.replace(/\s+/g, ' ').slice(0, 90)}
              </span>
            ) : null}
          </div>
          {showThink ? (
            <pre style={{ marginTop: '6px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', color: TEXT_MAIN, maxHeight: '360px', overflow: 'auto', lineHeight: 1.5 }}>
              {m.thinkingText}
            </pre>
          ) : null}
        </div>
      ) : null}

      {m.toolCalls.length > 0 && !focusedMode ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginBottom: m.content ? '8px' : '0' }}>
          {m.toolCalls.map((tc, idx) => {
            const tcKey = `tc-${m.id}-${idx}`;
            const open = expandAllTools || Boolean(expandedKeys[tcKey]);
            const preview = previewToolArgs(tc.inputJson);
            return (
              <div key={tcKey} style={{ borderRadius: '6px', border: '1px solid rgba(217,119,6,0.32)', background: 'rgba(217,119,6,0.07)', padding: '6px 10px' }}>
                <div style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }} onClick={() => onToggle(tcKey)}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: 1 }}>
                    <span style={{ color: '#d97706', fontSize: '11px' }}>{open ? '▼' : '▶'}</span>
                    <span style={PILL('#d97706', 'rgba(217,119,6,0.16)')}>{tc.toolName}</span>
                    {tc.category ? <span style={{ color: TEXT_MUTED, fontSize: '11px' }}>{tc.category}</span> : null}
                    {preview ? (
                      <span style={{ color: TEXT_MAIN, fontSize: '11.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{preview}</span>
                    ) : null}
                  </div>
                  {tc.resultContentLength > 0 ? (
                    <span style={{ color: TEXT_MUTED, fontSize: '11px', whiteSpace: 'nowrap' }}>
                      {isEn ? `${fmtTokens(tc.resultContentLength)} chars` : `返回 ${fmtTokens(tc.resultContentLength)} chars`}
                    </span>
                  ) : null}
                </div>
                {open ? (
                  <div style={{ marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {tc.inputJson ? (
                      <div>
                        <div style={{ fontSize: '11px', color: TEXT_MUTED, marginBottom: '2px' }}>Input</div>
                        <pre style={{ margin: 0, padding: '8px', borderRadius: '5px', background: SURFACE, border: `1px solid ${BORDER}`, color: TEXT_MAIN, fontSize: '11.5px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: '240px', overflow: 'auto' }}>
                          {prettyJson(tc.inputJson)}
                        </pre>
                      </div>
                    ) : null}
                    {tc.resultContent ? (
                      <div>
                        <div style={{ fontSize: '11px', color: TEXT_MUTED, marginBottom: '2px' }}>Output</div>
                        <pre style={{ margin: 0, padding: '8px', borderRadius: '5px', background: SURFACE, border: `1px solid ${BORDER}`, color: TEXT_MAIN, fontSize: '11.5px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: '260px', overflow: 'auto' }}>
                          {tc.resultContent}
                        </pre>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {isUser && userParts ? (() => {
        const displayBody = showRawUser ? userParts.raw : userParts.clean;
        const isLong = !showRawUser && displayBody.length > 360;
        const shownText = isLong && !expandedLong ? `${displayBody.slice(0, 360)}…` : displayBody;
        return (
          <div>
            <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.55, color: TEXT_MAIN }}>{shownText}</div>
            {userParts.hasWrapper || isLong ? (
              <div style={{ display: 'flex', gap: '6px', marginTop: '6px', flexWrap: 'wrap' }}>
                {isLong ? (
                  <button type="button" style={{ ...BTN(false), fontSize: '11px', padding: '2px 8px' }} onClick={() => onToggle(longKey)}>
                    {expandedLong ? (isEn ? 'Collapse' : '收起正文') : (isEn ? `Expand full prompt (${displayBody.length} chars)` : `展开完整输入 (${displayBody.length} chars)`)}
                  </button>
                ) : null}
                {userParts.hasWrapper ? (
                  <button type="button" style={{ ...BTN(false), fontSize: '11px', padding: '2px 8px' }} onClick={() => onToggle(rawKey)}>
                    {showRawUser ? (isEn ? 'Hide raw envelope' : '收起原始注入上下文') : (isEn ? 'Show raw injected context' : '查看原始系统注入')}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })() : m.content ? (
        <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.55, color: TEXT_MAIN }}>{m.content}</div>
      ) : null}
    </div>
  );
}

export function SessionTrajectoryView({
  sessionId,
  cliSessionId,
  onOpenSession,
}: {
  sessionId: string;
  cliSessionId?: string;
  onOpenSession?: (id: string) => void;
}) {
  const isEn = useDashboardLocale() === 'en';
  const [data, setData] = useState<TrajectorySessionDetail | null>(null);
  const [messages, setMessages] = useState<TrajectoryMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState('');
  const [syncError, setSyncError] = useState('');
  const [focusedMode, setFocusedMode] = useState(false);
  const [showSystem, setShowSystem] = useState(false);
  const [expandAllThinking, setExpandAllThinking] = useState(false);
  const [expandAllTools, setExpandAllTools] = useState(false);
  const [toolFilter, setToolFilter] = useState('');
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({});
  const reqIdRef = useRef(0);

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setLoadingMore(false);
    setError('');
    setSyncError('');
    setToolFilter('');
    setExpandedKeys({});
    try {
      const qs = new URLSearchParams({ limit: '100', offset: '0' });
      if (cliSessionId) qs.set('cliSessionId', cliSessionId);
      const res = await requestJson<TrajectorySessionDetail & { ok?: boolean }>(
        `/api/insights/trajectory/by-session/${encodeURIComponent(sessionId)}?${qs.toString()}`,
        { cache: 'no-store' },
      );
      if (reqId !== reqIdRef.current) return;
      setData(res);
      setMessages(res.messages ?? []);
    } catch (err) {
      if (reqId !== reqIdRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, [sessionId, cliSessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadMore = useCallback(async () => {
    if (!data?.hasMore || loadingMore) return;
    const gen = reqIdRef.current;
    setLoadingMore(true);
    try {
      const qs = new URLSearchParams({ limit: '120', offset: String(messages.length) });
      if (cliSessionId) qs.set('cliSessionId', cliSessionId);
      const res = await requestJson<TrajectorySessionDetail>(
        `/api/insights/trajectory/by-session/${encodeURIComponent(sessionId)}?${qs.toString()}`,
        { cache: 'no-store' },
      );
      // Guard against stale responses after switching sessions or triggering a reload
      if (gen !== reqIdRef.current) return;
      setMessages(prev => [...prev, ...(res.messages ?? [])]);
      setData(prev => (prev ? { ...prev, hasMore: res.hasMore, messageTotal: res.messageTotal } : res));
    } catch (err) {
      if (gen === reqIdRef.current) {
        setSyncError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (gen === reqIdRef.current) setLoadingMore(false);
    }
  }, [data?.hasMore, loadingMore, messages.length, sessionId, cliSessionId]);

  const triggerSync = useCallback(async () => {
    setSyncing(true);
    setSyncError('');
    try {
      const res = await sendJson<{ ok?: boolean; detail?: string; error?: string }>(
        'POST',
        '/api/insights/trajectory/sync',
        undefined,
        controlCsrfHeaders(),
      );
      if (!res.ok) {
        setSyncError(res.body?.detail || res.body?.error || `HTTP ${res.status}`);
        return;
      }
      await load();
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  }, [load]);

  const toggleExpand = useCallback((key: string) => {
    setExpandedKeys(prev => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const visibleMessages = useMemo(() => {
    return messages.filter(m => {
      if (m.isSystem && !showSystem) return false;
      if (focusedMode) {
        if (m.role !== 'user' && m.role !== 'assistant') return false;
        if (m.role === 'assistant' && !m.content.trim()) return false;
      }
      if (toolFilter) {
        return m.toolCalls.some(tc => tc.toolName === toolFilter);
      }
      return true;
    });
  }, [messages, showSystem, focusedMode, toolFilter]);

  if (loading) return <LoadingState label={isEn ? 'Loading full trajectory & thinking trace…' : '正在加载完整执行轨迹与思考链…'} compact />;
  if (error) {
    return (
      <div style={{ padding: '16px', color: '#dc2626', background: 'rgba(239,68,68,0.1)', borderRadius: '8px' }}>
        {isEn ? `Failed to load trajectory: ${error}` : `加载完整轨迹失败：${error}`}
      </div>
    );
  }
  if (!data?.available || !data.found || !data.session) {
    return (
      <div style={{ padding: '18px', borderRadius: '10px', background: SURFACE, color: TEXT_MAIN, border: `1px solid ${BORDER}` }}>
        <div style={{ fontWeight: 600, marginBottom: '6px' }}>
          {data?.available
            ? (isEn ? 'Session not yet indexed in local trajectory archive' : '暂未在本地轨迹库中索引到该会话')
            : (isEn ? 'Local AgentsView archive not initialized on this host' : '本机尚未初始化 AgentsView 轨迹库')}
        </div>
        <p style={{ margin: '0 0 12px', fontSize: '12.5px', color: TEXT_MUTED }}>
          {data?.available
            ? (isEn ? 'If this session just started, click Sync below to index its latest transcript, thinking chain, and tool calls.' : '如果这是刚产生的新会话，点击下方按钮同步最新落盘日志即可查看完整 Thinking 与工具调用。')
            : (isEn ? 'Install agentsview and run one sync to aggregate trajectories across 50+ coding CLIs.' : '安装 agentsview 并运行一次同步后，Botmux 将自动汇聚 DSH / Antigravity / OhMyPi / Claude / Codex / TraeX 等 50+ 工具的完整轨迹。')}
        </p>
        {syncError ? <p style={{ margin: '0 0 10px', fontSize: '12px', color: '#dc2626' }}>{syncError}</p> : null}
        <button type="button" style={BTN(true)} disabled={syncing} onClick={() => void triggerSync()}>
          {syncing ? (isEn ? 'Syncing…' : '正在同步轨迹…') : (isEn ? 'Sync latest trajectories' : '立即同步最新轨迹')}
        </button>
      </div>
    );
  }

  const s = data.session;
  const toolStats = data.aggregates.byTool;
  const maxToolCount = toolStats[0]?.count || 1;

  return (
    <div
      data-testid="native-trajectory-view"
      style={{
        background: SURFACE,
        color: TEXT_MAIN,
        border: `1px solid ${BORDER}`,
        borderRadius: '10px',
        overflow: 'hidden',
        fontSize: '13px',
      }}
    >
      {/* Header & Controls */}
      <div style={{ padding: '12px 14px', borderBottom: `1px solid ${BORDER}`, display: 'flex', flexDirection: 'column', gap: '8px', background: SURFACE_MUTED }}>
        <div className="trajectory-detail-title" style={{ fontSize: '14px', fontWeight: 600, lineHeight: 1.35 }}>{s.cleanTitle}</div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <AgentBadge agent={s.agent} />
            {s.botmux?.botName ? <span style={PILL(ACCENT, ACCENT_SOFT)}>{s.botmux.botName}</span> : null}
            <GradeBadge grade={s.healthGrade} isEn={isEn} />
            {s.models.slice(0, 3).map(mdl => <span key={mdl} style={PILL(TEXT_MUTED, 'rgba(148,163,184,0.14)')}>{mdl}</span>)}
            <span style={{ fontSize: '11px', color: TEXT_MUTED, fontFamily: 'monospace' }}>
              {(s.botmuxSessionId || s.id).slice(0, 8)}
            </span>
          </div>
          <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
            <button type="button" style={BTN(focusedMode)} onClick={() => setFocusedMode(v => !v)}>
              {focusedMode ? (isEn ? 'Q&A Only' : '仅问答') : (isEn ? 'Full Trace' : '全量轨迹')}
            </button>
            <button type="button" style={BTN(expandAllThinking)} onClick={() => setExpandAllThinking(v => !v)}>
              {isEn ? `Thinking (${data.thinkingCount})` : `思考链 (${data.thinkingCount})`}
            </button>
            <button type="button" style={BTN(expandAllTools)} onClick={() => setExpandAllTools(v => !v)}>
              {isEn ? `Tools (${data.toolCallTotal})` : `工具详情 (${data.toolCallTotal})`}
            </button>
            <button type="button" style={BTN(showSystem)} onClick={() => setShowSystem(v => !v)}>System</button>
            <button type="button" style={BTN(false)} disabled={syncing} onClick={() => void triggerSync()}>
              {syncing ? (isEn ? 'Syncing…' : '同步中…') : (isEn ? 'Sync' : '同步')}
            </button>
          </div>
        </div>
        {syncError ? <div style={{ fontSize: '12px', color: '#dc2626' }}>{syncError}</div> : null}
      </div>

      {/* Metrics + Body + Analysis Grid */}
      <div className="trajectory-detail-grid">
        <div className="trajectory-detail-messages">
          {toolFilter ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px', fontSize: '12px', color: '#d97706' }}>
              <span>{isEn ? `Filtered by tool: ${toolFilter}` : `已按工具过滤：${toolFilter}`}</span>
              <button type="button" style={BTN(false)} onClick={() => setToolFilter('')}>{isEn ? 'Clear' : '清除过滤'}</button>
            </div>
          ) : null}
          {visibleMessages.map(m => (
            <TrajectoryMessageCard
              key={m.id}
              m={m}
              isEn={isEn}
              focusedMode={focusedMode}
              expandAllThinking={expandAllThinking}
              expandAllTools={expandAllTools}
              expandedKeys={expandedKeys}
              onToggle={toggleExpand}
            />
          ))}
          {data.hasMore ? (
            <div style={{ textAlign: 'center', padding: '10px' }}>
              <button type="button" style={BTN(true)} disabled={loadingMore} onClick={() => void loadMore()}>
                {loadingMore
                  ? (isEn ? 'Loading…' : '加载中…')
                  : (isEn ? `Load more (${messages.length} / ${data.messageTotal})` : `加载更多消息（已加载 ${messages.length} / ${data.messageTotal}）`)}
              </button>
            </div>
          ) : null}
        </div>

        {/* Right Session Analysis */}
        <div className="trajectory-detail-rail" style={{ background: SURFACE_MUTED }}>
          <strong style={{ fontSize: '13px' }}>{isEn ? 'Session Vitals' : '执行分析（Vitals）'}</strong>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
            {[
              [isEn ? 'Duration' : '耗时', fmtDuration(s.startedAt, s.endedAt)],
              [isEn ? 'Msgs / Turns' : '消息 / 轮次', `${s.messageCount} / ${s.userMessageCount}`],
              ['Tool Calls', String(data.toolCallTotal)],
              [isEn ? 'Thinking' : 'Thinking 块', String(data.thinkingCount)],
              ['Peak Context', fmtTokens(s.peakContextTokens)],
              ['Output Tokens', fmtTokens(s.totalOutputTokens)],
              ['Compactions', String(s.compactionCount)],
              [isEn ? 'Tool Alerts' : '工具异常', String(s.toolFailureCount)],
            ].map(([label, val]) => (
              <div key={label} style={{ padding: '7px 8px', borderRadius: '7px', background: SURFACE, border: `1px solid ${BORDER}` }}>
                <div style={{ fontSize: '10.5px', color: TEXT_MUTED }}>{label}</div>
                <div style={{ fontSize: '13px', fontWeight: 600, marginTop: '2px' }}>{val}</div>
              </div>
            ))}
          </div>
          {s.cwd ? (
            <div style={{ fontSize: '11.5px', color: TEXT_MUTED, wordBreak: 'break-all' }}>
              <div style={{ color: TEXT_MAIN, fontWeight: 600, marginBottom: '2px' }}>{isEn ? 'Working Directory' : '工作目录'}</div>
              {s.cwd}
            </div>
          ) : null}
          {toolStats.length > 0 ? (
            <div>
              <div style={{ fontSize: '12px', fontWeight: 600, marginBottom: '6px' }}>{isEn ? 'Tool Breakdown (click to filter)' : '工具调用分布（点击过滤）'}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                {toolStats.slice(0, 14).map(t => {
                  const pct = Math.max(6, Math.round((t.count / maxToolCount) * 100));
                  const active = toolFilter === t.toolName;
                  return (
                    <div
                      key={t.toolName}
                      onClick={() => setToolFilter(active ? '' : t.toolName)}
                      style={{ cursor: 'pointer', padding: '4px 6px', borderRadius: '5px', background: active ? 'rgba(217,119,6,0.16)' : SURFACE, border: `1px solid ${BORDER}` }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px', marginBottom: '2px' }}>
                        <span style={{ color: active ? '#d97706' : TEXT_MAIN }}>{t.toolName}</span>
                        <span style={{ color: TEXT_MUTED }}>{t.count}</span>
                      </div>
                      <div style={{ height: '4px', borderRadius: '99px', background: 'rgba(148,163,184,0.2)', overflow: 'hidden' }}>
                        <div style={{ width: `${pct}%`, height: '100%', background: active ? '#d97706' : ACCENT }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
          {data.children.length > 0 ? (
            <div>
              <div style={{ fontSize: '12px', fontWeight: 600, marginBottom: '6px' }}>Subagents ({data.children.length})</div>
              {data.children.map(ch => (
                <div
                  key={ch.id}
                  onClick={() => onOpenSession?.(ch.botmuxSessionId || ch.id)}
                  style={{ padding: '6px 8px', marginBottom: '4px', borderRadius: '6px', background: ACCENT_SOFT, cursor: onOpenSession ? 'pointer' : 'default', fontSize: '11.5px', color: ACCENT }}
                >
                  {ch.cleanTitle.slice(0, 44)} ({ch.messageCount} msg)
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

interface TrajectoryStatusResp {
  available: boolean;
  totalSessions: number;
  agents: Array<{ name: string; sessionCount: number }>;
  botmuxAntigravityDirs: number | null;
}

interface TrajectoryUsageResp {
  available: boolean;
  totals: { sessions: number; messages: number; outputTokens: number; peakContextTokensMax: number };
  byAgent: Array<{ agent: string; sessions: number; messages: number; outputTokens: number }>;
  byModel: Array<{ model: string; messages: number; outputTokens: number }>;
  daily: Array<{ date: string; sessions: number; outputTokens: number }>;
}

const TRAJECTORY_SESSION_PAGE_SIZE = 100;

export function TrajectoryExplorerPanel({ initialSessionId }: { initialSessionId?: string | null }) {
  const isEn = useDashboardLocale() === 'en';
  const [subTab, setSubTab] = useState<'browse' | 'search' | 'usage'>('browse');
  const [status, setStatus] = useState<TrajectoryStatusResp | null>(null);
  const [agentFilter, setAgentFilter] = useState('');
  const [botmuxOnly, setBotmuxOnly] = useState(false);
  const [quickFilter, setQuickFilter] = useState('');
  const [sessions, setSessions] = useState<TrajectorySessionSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [sessionOffset, setSessionOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(initialSessionId ?? null);
  const [loadingList, setLoadingList] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState('');

  const [searchQ, setSearchQ] = useState('');
  const [searchAgent, setSearchAgent] = useState('');
  const [searchResults, setSearchResults] = useState<TrajectorySearchResult[]>([]);
  const [searching, setSearching] = useState(false);

  const [usage, setUsage] = useState<TrajectoryUsageResp | null>(null);
  const [loadingUsage, setLoadingUsage] = useState(false);
  const [usageError, setUsageError] = useState('');
  const [usageGeneration, setUsageGeneration] = useState(0);

  const sessionsReqIdRef = useRef(0);
  const searchReqIdRef = useRef(0);
  const usageRequestedGenerationRef = useRef(-1);

  const loadStatus = useCallback(async () => {
    try {
      const st = await requestJson<TrajectoryStatusResp>('/api/insights/trajectory/status', { cache: 'no-store' });
      setStatus(st);
    } catch {
      // ignore
    }
  }, []);

  const loadSessions = useCallback(async () => {
    const gen = ++sessionsReqIdRef.current;
    setLoadingList(true);
    try {
      const qs = new URLSearchParams({
        limit: String(TRAJECTORY_SESSION_PAGE_SIZE),
        offset: String(sessionOffset),
      });
      if (agentFilter) qs.set('agent', agentFilter);
      if (botmuxOnly) qs.set('botmux_only', '1');
      if (quickFilter.trim()) qs.set('q', quickFilter.trim());
      const res = await requestJson<{ total: number; sessions: TrajectorySessionSummary[] }>(
        `/api/insights/trajectory/sessions?${qs.toString()}`,
        { cache: 'no-store' },
      );
      if (gen !== sessionsReqIdRef.current) return;
      const list = res.sessions ?? [];
      const nextTotal = res.total ?? list.length;
      if (sessionOffset > 0 && sessionOffset >= nextTotal) {
        setSessionOffset(0);
        return;
      }
      setSessions(list);
      setTotal(nextTotal);
      setSelectedId(prev => (prev && (list.some(s => s.id === prev || s.botmuxSessionId === prev))) ? prev : (list[0]?.id ?? null));
    } catch (err) {
      if (gen === sessionsReqIdRef.current) {
        setSyncError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (gen === sessionsReqIdRef.current) setLoadingList(false);
    }
  }, [agentFilter, botmuxOnly, quickFilter, sessionOffset]);

  const loadSessionsRef = useRef(loadSessions);
  useLayoutEffect(() => {
    loadSessionsRef.current = loadSessions;
  }, [loadSessions]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    if (subTab !== 'usage' || usageRequestedGenerationRef.current === usageGeneration) return;
    usageRequestedGenerationRef.current = usageGeneration;
    setLoadingUsage(true);
    setUsageError('');
    void requestJson<TrajectoryUsageResp>('/api/insights/trajectory/usage', { cache: 'no-store' })
      .then(result => {
        setUsage(result);
        setUsageError('');
      })
      .catch(err => {
        setUsage(null);
        setUsageError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setLoadingUsage(false));
  }, [subTab, usageGeneration]);

  const handleSync = useCallback(async () => {
    setSyncing(true);
    setSyncError('');
    try {
      const res = await sendJson<{ ok?: boolean; detail?: string; error?: string }>(
        'POST',
        '/api/insights/trajectory/sync',
        undefined,
        controlCsrfHeaders(),
      );
      if (!res.ok) {
        setSyncError(res.body?.detail || res.body?.error || `HTTP ${res.status}`);
        return;
      }
      await Promise.all([loadStatus(), loadSessionsRef.current()]);
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  }, [loadStatus]);

  const handleSearch = useCallback(async (e: FormEvent) => {
    e.preventDefault();
    if (!searchQ.trim()) return;
    const gen = ++searchReqIdRef.current;
    setSearching(true);
    setSyncError('');
    try {
      const qs = new URLSearchParams({ q: searchQ.trim(), limit: '40' });
      if (searchAgent) qs.set('agent', searchAgent);
      const res = await requestJson<{ results: TrajectorySearchResult[] }>(
        `/api/insights/trajectory/search?${qs.toString()}`,
        { cache: 'no-store' },
      );
      if (gen !== searchReqIdRef.current) return;
      setSearchResults(res.results ?? []);
    } catch (err) {
      if (gen === searchReqIdRef.current) {
        setSyncError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (gen === searchReqIdRef.current) setSearching(false);
    }
  }, [searchQ, searchAgent]);

  const inputStyle: CSSProperties = {
    background: SURFACE,
    border: `1px solid ${BORDER}`,
    borderRadius: '7px',
    color: TEXT_MAIN,
    padding: '6px 10px',
    fontSize: '12px',
    outline: 'none',
  };

  return (
    <div
      data-testid="native-trajectory-explorer"
      style={{
        background: SURFACE,
        color: TEXT_MAIN,
        border: `1px solid ${BORDER}`,
        borderRadius: '12px',
        overflow: 'hidden',
        minHeight: '72vh',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {/* Top Bar */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', padding: '10px 14px', borderBottom: `1px solid ${BORDER}`, flexWrap: 'wrap', background: SURFACE_MUTED }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <strong style={{ fontSize: '14px' }}>{isEn ? 'Multi-Agent Trajectories' : '多 Agent 执行轨迹库'}</strong>
          <span style={PILL(status?.available ? '#16a34a' : '#d97706', status?.available ? 'rgba(22,163,74,0.14)' : 'rgba(217,119,6,0.14)')}>
            {status?.available
              ? (isEn ? `${status.totalSessions} indexed` : `已索引 ${status.totalSessions} 条`)
              : (isEn ? 'Local archive unavailable' : '未检测到本地轨迹库')}
          </span>
          {(status?.botmuxAntigravityDirs ?? 0) > 0 ? (
            <span style={PILL('#7c3aed', 'rgba(124,58,237,0.14)')}>
              {isEn ? `AGY Botmux dirs: ${status?.botmuxAntigravityDirs}` : `Antigravity Botmux 目录 ${status?.botmuxAntigravityDirs}`}
            </span>
          ) : null}
          <button type="button" style={BTN(subTab === 'browse')} onClick={() => setSubTab('browse')}>
            {isEn ? `Sessions (${total})` : `轨迹浏览 (${total})`}
          </button>
          <button type="button" style={BTN(subTab === 'search')} onClick={() => setSubTab('search')}>
            {isEn ? 'Search' : '跨工具搜索'}
          </button>
          <button type="button" style={BTN(subTab === 'usage')} onClick={() => setSubTab('usage')}>
            {isEn ? 'Usage' : '多端用量统计'}
          </button>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 }}>
          {syncError ? <span style={{ fontSize: '12px', color: '#dc2626', overflowWrap: 'anywhere' }}>{syncError}</span> : null}
          <button type="button" style={BTN(true)} disabled={syncing} onClick={() => void handleSync()}>
            {syncing ? (isEn ? 'Syncing…' : '同步中…') : (isEn ? 'Refresh & Sync' : '刷新并同步')}
          </button>
        </div>
      </div>

      {subTab === 'browse' ? (
        <div className="trajectory-browse">
          <div className="trajectory-session-list" style={{ background: SURFACE_MUTED }}>
            <div style={{ padding: '10px', borderBottom: `1px solid ${BORDER}`, display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <input
                style={{ ...inputStyle, width: '100%', boxSizing: 'border-box' }}
                placeholder={isEn ? 'Filter title / bot / session ID…' : '筛选标题 / Bot 名 / Session ID…'}
                value={quickFilter}
                onChange={e => { setQuickFilter(e.target.value); setSessionOffset(0); }}
              />
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                <button type="button" style={BTN(agentFilter === '')} onClick={() => { setAgentFilter(''); setSessionOffset(0); }}>{isEn ? 'All' : '全部'}</button>
                {(status?.agents ?? []).map(a => (
                  <button key={a.name} type="button" style={BTN(agentFilter === a.name)} onClick={() => { setAgentFilter(agentFilter === a.name ? '' : a.name); setSessionOffset(0); }}>
                    {AGENT_STYLES[a.name]?.label ?? a.name} ({a.sessionCount})
                  </button>
                ))}
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: TEXT_MUTED, cursor: 'pointer' }}>
                <input type="checkbox" checked={botmuxOnly} onChange={e => { setBotmuxOnly(e.target.checked); setSessionOffset(0); }} />
                {isEn ? 'Botmux-linked sessions only' : '仅显示 Botmux 关联会话'}
              </label>
            </div>
            <div className="trajectory-session-items">
              {loadingList ? (
                <div style={{ padding: '14px', color: TEXT_MUTED }}>{isEn ? 'Loading sessions…' : '加载会话列表…'}</div>
              ) : sessions.length === 0 ? (
                <div style={{ padding: '14px', color: TEXT_MUTED }}>{isEn ? 'No matching sessions' : '没有匹配的会话'}</div>
              ) : sessions.map(s => {
                const active = selectedId === s.id || (Boolean(s.botmuxSessionId) && selectedId === s.botmuxSessionId);
                return (
                  <div
                    key={s.id}
                    onClick={() => setSelectedId(s.id)}
                    style={{
                      padding: '10px 12px',
                      borderBottom: `1px solid ${BORDER}`,
                      borderLeft: active ? `3px solid ${ACCENT}` : '3px solid transparent',
                      background: active ? ACCENT_SOFT : 'transparent',
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', marginBottom: '4px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '5px', minWidth: 0 }}>
                        <AgentBadge agent={s.agent} />
                        {s.botmux?.botName ? <span style={PILL(ACCENT, ACCENT_SOFT)}>{s.botmux.botName}</span> : null}
                      </div>
                      <span style={{ fontSize: '11px', color: TEXT_MUTED, whiteSpace: 'nowrap' }}>{fmtRelative(s.endedAt || s.startedAt, isEn)}</span>
                    </div>
                    <div style={{ fontSize: '12.5px', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginBottom: '4px' }} title={s.cleanTitle}>
                      {s.cleanTitle}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '11px', color: TEXT_MUTED }}>
                      <span>{s.messageCount} msg</span>
                      {s.totalOutputTokens > 0 ? <span>Out {fmtTokens(s.totalOutputTokens)}</span> : null}
                      <GradeBadge grade={s.healthGrade} isEn={isEn} />
                    </div>
                  </div>
                );
              })}
            </div>
            <div data-testid="trajectory-pagination" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', padding: '8px 10px', borderTop: `1px solid ${BORDER}`, flexWrap: 'wrap' }}>
              <button
                type="button"
                style={BTN(false)}
                disabled={loadingList || sessionOffset === 0}
                onClick={() => setSessionOffset(value => Math.max(0, value - TRAJECTORY_SESSION_PAGE_SIZE))}
              >{isEn ? 'Previous' : '上一页'}</button>
              <span style={{ fontSize: '11px', color: TEXT_MUTED }}>
                {total === 0 ? '0 / 0' : `${sessionOffset + 1}–${Math.min(sessionOffset + sessions.length, total)} / ${total}`}
              </span>
              <button
                type="button"
                style={BTN(false)}
                disabled={loadingList || sessionOffset + sessions.length >= total}
                onClick={() => setSessionOffset(value => value + TRAJECTORY_SESSION_PAGE_SIZE)}
              >{isEn ? 'Next' : '下一页'}</button>
            </div>
          </div>
          <div className="trajectory-detail-pane">
            {selectedId ? (
              <SessionTrajectoryView key={selectedId} sessionId={selectedId} onOpenSession={id => setSelectedId(id)} />
            ) : (
              <div style={{ padding: '24px', color: TEXT_MUTED }}>{isEn ? 'Select a session to view its full trajectory and thinking trace' : '从左侧选择会话查看完整执行轨迹与思考链'}</div>
            )}
          </div>
        </div>
      ) : subTab === 'search' ? (
        <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <form onSubmit={e => void handleSearch(e)} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <input
              style={{ ...inputStyle, flex: 1, minWidth: '240px', padding: '8px 12px' }}
              placeholder={isEn ? 'Search prompts, responses, and thinking blocks across all harnesses…' : '跨所有 Harness 搜索对话正文与 Thinking 思考链…'}
              value={searchQ}
              onChange={e => setSearchQ(e.target.value)}
            />
            <select style={inputStyle} value={searchAgent} onChange={e => setSearchAgent(e.target.value)}>
              <option value="">{isEn ? 'All Harnesses' : '全部 Harness'}</option>
              {(status?.agents ?? []).map(a => <option key={a.name} value={a.name}>{AGENT_STYLES[a.name]?.label ?? a.name}</option>)}
            </select>
            <button type="submit" style={BTN(true)} disabled={searching}>{searching ? (isEn ? 'Searching…' : '搜索中…') : (isEn ? 'Search' : '搜索')}</button>
          </form>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '62vh', overflowY: 'auto' }}>
            {searchResults.length === 0 ? (
              <div style={{ color: TEXT_MUTED, padding: '8px 0' }}>
                {searchQ ? (isEn ? 'No matches' : '无匹配结果') : (isEn ? 'Enter keywords to search transcripts and thinking traces' : '输入关键词回车检索全部历史轨迹与 Thinking')}
              </div>
            ) : searchResults.map((r, i) => (
              <div
                key={`${r.sessionId}-${i}`}
                onClick={() => { setSelectedId(r.sessionId); setSubTab('browse'); }}
                style={{ padding: '10px 12px', borderRadius: '8px', border: `1px solid ${BORDER}`, background: SURFACE_MUTED, cursor: 'pointer' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px', flexWrap: 'wrap' }}>
                  <AgentBadge agent={r.agent} />
                  {r.botName ? <span style={PILL(ACCENT, ACCENT_SOFT)}>{r.botName}</span> : null}
                  <strong>{r.cleanTitle}</strong>
                  {r.endedAt ? <span style={{ marginLeft: 'auto', fontSize: '11px', color: TEXT_MUTED }}>{fmtRelative(r.endedAt, isEn)}</span> : null}
                </div>
                <div style={{ fontSize: '12px', color: TEXT_MUTED, lineHeight: 1.5 }}>{r.snippet}</div>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px', maxHeight: '70vh', overflowY: 'auto' }}>
          {loadingUsage ? <LoadingState label={isEn ? 'Loading usage…' : '加载用量统计…'} compact /> : usageError ? (
            <div data-testid="trajectory-usage-error" style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', color: '#dc2626' }}>
              <span>{isEn ? `Failed to load usage: ${usageError}` : `用量统计加载失败：${usageError}`}</span>
              <button type="button" style={BTN(false)} onClick={() => setUsageGeneration(value => value + 1)}>
                {isEn ? 'Retry' : '重试'}
              </button>
            </div>
          ) : !usage?.available ? (
            <div style={{ color: TEXT_MUTED }}>{isEn ? 'No usage data available' : '暂无用量统计'}</div>
          ) : (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' }}>
                {[
                  [isEn ? 'Indexed Sessions' : '已索引会话', String(usage.totals.sessions)],
                  [isEn ? 'Total Messages' : '总消息数', fmtTokens(usage.totals.messages)],
                  [isEn ? 'Output Tokens' : '总 Output Tokens', fmtTokens(usage.totals.outputTokens)],
                  [isEn ? 'Max Peak Context' : '最大 Peak Context', fmtTokens(usage.totals.peakContextTokensMax)],
                ].map(([k, v]) => (
                  <div key={k} style={{ padding: '12px', borderRadius: '8px', background: SURFACE_MUTED, border: `1px solid ${BORDER}` }}>
                    <div style={{ fontSize: '11px', color: TEXT_MUTED }}>{k}</div>
                    <div style={{ fontSize: '18px', fontWeight: 700, marginTop: '4px' }}>{v}</div>
                  </div>
                ))}
              </div>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    {(isEn ? ['Harness', 'Sessions', 'Messages', 'Output Tokens'] : ['Harness', '会话数', '消息数', 'Output Tokens']).map(h => (
                      <th key={h} style={{ textAlign: 'left', padding: '7px 10px', borderBottom: `1px solid ${BORDER}`, color: TEXT_MUTED, fontSize: '11.5px' }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {usage.byAgent.map(a => (
                    <tr key={a.agent}>
                      <td style={{ padding: '7px 10px', borderBottom: `1px solid ${BORDER}` }}><AgentBadge agent={a.agent} /></td>
                      <td style={{ padding: '7px 10px', borderBottom: `1px solid ${BORDER}` }}>{a.sessions}</td>
                      <td style={{ padding: '7px 10px', borderBottom: `1px solid ${BORDER}` }}>{fmtTokens(a.messages)}</td>
                      <td style={{ padding: '7px 10px', borderBottom: `1px solid ${BORDER}` }}>{fmtTokens(a.outputTokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {usage.byModel.length > 0 ? (
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr>
                      {(isEn ? ['Model (Top 15)', 'Messages', 'Output Tokens'] : ['Model (Top 15)', '消息数', 'Output Tokens']).map(h => (
                        <th key={h} style={{ textAlign: 'left', padding: '7px 10px', borderBottom: `1px solid ${BORDER}`, color: TEXT_MUTED, fontSize: '11.5px' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {usage.byModel.map(m => (
                      <tr key={m.model}>
                        <td style={{ padding: '7px 10px', borderBottom: `1px solid ${BORDER}` }}>{m.model}</td>
                        <td style={{ padding: '7px 10px', borderBottom: `1px solid ${BORDER}` }}>{fmtTokens(m.messages)}</td>
                        <td style={{ padding: '7px 10px', borderBottom: `1px solid ${BORDER}` }}>{fmtTokens(m.outputTokens)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  );
}

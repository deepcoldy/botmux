import { createContext, memo, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { WorkspaceAgentsSnapshot } from '../../services/bot-workspace-agents.js';
import { workspaceAgentsSaveContent } from '../../services/workspace-agents-format.js';
import { FieldTitle, Html, IconTip, InfoTip, LoadingState, OverflowText, RefreshIconButton } from './dashboard-components.js';
import { sendJson } from './dashboard-api.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { confirm } from './confirm-modal.js';
import { setLeaveGuard } from './leave-guard.js';
import { ModalDialog } from './modal-dialog.js';
import { previewMarkdownHtml } from './preview-markdown.js';
import { useT } from './react-hooks.js';

// The server decodes UTF-8 with BOM preserved, so the snapshot content starts
// with U+FEFF. The textarea must edit BOM-free text: otherwise typing before
// the invisible BOM leaves it mid-draft and the save-time BOM restore prepends
// a second one. The shared format helper re-adds exactly the original BOM.
const editableText = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
// Html assigns innerHTML when rendered. Layout/notice changes must keep the
// unchanged preview nodes alive, including their independent scroll state.
const AgentsPreviewHtml = memo(Html);
type EditorTarget = { appId: string; autoWorktree?: boolean };
type EditorScrollPosition = { element: HTMLElement; top: number; left: number };
type EditorScrollLayout = { width: number; height: number; scrollWidth: number; scrollHeight: number };
type EditorScrollBookmark = { element: HTMLElement; desired: EditorScrollPosition; applied: EditorScrollPosition; layout: EditorScrollLayout };
type SourceContext = { start: number; end: number; direction: string; intent: 'preserve' | 'caret' | 'reading';
  caretPending: boolean; selecting: boolean };
const elementScrollLayout = (element: HTMLElement | null) => ({ width: element?.clientWidth ?? 0, height: element?.clientHeight ?? 0,
  scrollWidth: element?.scrollWidth ?? 0, scrollHeight: element?.scrollHeight ?? 0 });
const sameScrollLayout = (a: EditorScrollLayout, b: EditorScrollLayout) =>
  a.width === b.width && a.height === b.height && a.scrollWidth === b.scrollWidth && a.scrollHeight === b.scrollHeight;

/** Measure the active selection edge using the browser's wrapping/font layout. */
function revealSourceCaret(source: HTMLTextAreaElement, containers: (HTMLElement | null)[]): void {
  const style = getComputedStyle(source);
  const mirror = document.createElement('div');
  Object.assign(mirror.style, {
    position: 'fixed', left: '0', top: '0', visibility: 'hidden', pointerEvents: 'none',
    width: `${source.clientWidth}px`, boxSizing: 'border-box', border: '0', padding: style.padding,
    font: style.font, lineHeight: style.lineHeight, letterSpacing: style.letterSpacing,
    wordSpacing: style.wordSpacing, tabSize: style.tabSize, textIndent: style.textIndent, unicodeBidi: style.unicodeBidi,
    textAlign: style.textAlign, direction: style.direction, textTransform: style.textTransform,
    whiteSpace: source.wrap === 'off' ? 'pre' : 'pre-wrap', overflowWrap: 'break-word',
  });
  const edge = source.selectionDirection === 'backward' ? source.selectionStart : source.selectionEnd;
  mirror.textContent = source.value.slice(0, edge);
  const marker = document.createElement('span');
  marker.textContent = source.value.slice(edge) || '\u200b';
  mirror.append(marker);
  source.ownerDocument.body.append(mirror);
  try {
    const caret = marker.getClientRects()[0];
    if (!caret) return;
    const bounds = mirror.getBoundingClientRect();
    const height = Math.max(caret.height, parseFloat(style.lineHeight) || caret.height);
    const top = caret.top - bounds.top - (height - caret.height) / 2;
    const bottom = top + height;
    const left = caret.left - bounds.left;
    const paddingTop = parseFloat(style.paddingTop) || 0;
    const paddingBottom = parseFloat(style.paddingBottom) || 0;
    if (top < source.scrollTop + paddingTop) source.scrollTop = top - paddingTop;
    else if (bottom > source.scrollTop + source.clientHeight - paddingBottom) source.scrollTop = bottom - source.clientHeight + paddingBottom;
    if (left < source.scrollLeft) source.scrollLeft = left;
    else if (left > source.scrollLeft + source.clientWidth) source.scrollLeft = left - source.clientWidth;
    // Reveal the caret point rather than the whole textarea: a manually resized
    // textarea can be larger than both its body and the dialog's scroll viewport.
    for (const container of containers) {
      if (!container) continue;
      const sourceBounds = source.getBoundingClientRect();
      const caretTop = sourceBounds.top + source.clientTop + top - source.scrollTop;
      const caretBottom = caretTop + height;
      const containerBounds = container.getBoundingClientRect();
      const visibleTop = containerBounds.top + container.clientTop;
      const visibleBottom = visibleTop + container.clientHeight;
      if (caretTop < visibleTop) container.scrollTop += caretTop - visibleTop;
      else if (caretBottom > visibleBottom) container.scrollTop += caretBottom - visibleBottom;
    }
  } finally { mirror.remove(); }
}
const OpenWorkspaceAgentsContext = createContext<((target: EditorTarget) => void) | null>(null);

/** Keep the file draft outside the profile: roster refreshes may temporarily
 * replace or remount that profile while the operator is editing. */
export function WorkspaceAgentsDialogHost(props: { children: ReactNode }) {
  const [target, setTarget] = useState<EditorTarget | null>(null);
  return <OpenWorkspaceAgentsContext.Provider value={setTarget}>
    {props.children}
    {target && <WorkspaceAgentsDialog key={target.appId} {...target} onClose={() => setTarget(null)} />}
  </OpenWorkspaceAgentsContext.Provider>;
}

function validSnapshot(value: unknown): value is WorkspaceAgentsSnapshot {
  if (!value || typeof value !== 'object') return false;
  const file = value as Partial<WorkspaceAgentsSnapshot>;
  return typeof file.path === 'string' && /[\\/]AGENTS\.md$/.test(file.path)
    && typeof file.directoryRevision === 'string' && file.directoryRevision.length > 0
    && typeof file.revision === 'string' && file.revision.length > 0
    && typeof file.exists === 'boolean' && typeof file.content === 'string'
    && (file.exists || file.content === '')
    && typeof file.maxBytes === 'number' && Number.isSafeInteger(file.maxBytes) && file.maxBytes > 0;
}

export function WorkspaceAgentsEditor(props: { appId: string; autoWorktree?: boolean }) {
  const tr = useT();
  const openHosted = useContext(OpenWorkspaceAgentsContext);
  const [open, setOpen] = useState(false);
  return <section className="bd-section">
    <h3 className="bd-section-title"><FieldTitle help={tr('workspaceAgents.help')}>{tr('workspaceAgents.title')}</FieldTitle></h3>
    <div className="workspace-agents-entry">
    <button type="button" data-action="open-workspace-agents"
      onClick={() => { if (openHosted) openHosted({ appId: props.appId, autoWorktree: props.autoWorktree }); else setOpen(true); }}>{tr('workspaceAgents.open')}</button>
    </div>
    {open && <WorkspaceAgentsDialog appId={props.appId} autoWorktree={props.autoWorktree} onClose={() => setOpen(false)} />}
  </section>;
}

export function WorkspaceAgentsDialog(props: { appId: string; autoWorktree?: boolean; onClose(): void }) {
  const tr = useT();
  const titleId = useId();
  const [file, setFile] = useState<WorkspaceAgentsSnapshot | null>(null);
  const [draft, setDraft] = useState('');
  const [view, setView] = useState<'source' | 'preview'>('preview');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ key: string; ok?: boolean } | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const sourceRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollToRestore = useRef<{ positions: EditorScrollPosition[]; focusSource: boolean; revealCaret: boolean } | null>(null);
  const fullscreenScroll = useRef<{ view: 'source' | 'preview'; areas: EditorScrollBookmark[] } | null>(null);
  const sourceContext = useRef<SourceContext | null>(null);
  const caretFrame = useRef<number | null>(null);
  const layoutFrame = useRef<number | null>(null);
  const readFrame = useRef<number | null>(null);
  const layoutPending = useRef(false);
  const readPending = useRef(false);
  const readGesture = useRef<'pointer' | 'touch' | null>(null);
  const scrollKey = useRef<{ context: SourceContext | null; start: number; end: number; direction: string; top: number; mayScroll: boolean } | null>(null);
  const restoredCaret = useRef<HTMLTextAreaElement | null>(null);
  const restoredCaretTimer = useRef<number | null>(null);
  // An Escape that cancels an active IME composition arrives with
  // isComposing=true and belongs to the input method. The same key's default
  // action can still reach the native <dialog> cancel event, which
  // ModalDialog routes to requestClose(); this one-shot guard suppresses that
  // follow-up close/restore for the same key sequence.
  const imeEscapeGuard = useRef(false);
  const url = `/api/bots/${encodeURIComponent(props.appId)}/workspace-agents`;
  const dirty = file !== null && draft !== editableText(file.content);
  const canSave = file !== null && (dirty || !file.exists);
  const saveContent = workspaceAgentsSaveContent(file?.content ?? null, draft);
  const byteCount = new TextEncoder().encode(saveContent).length;
  const oversized = file !== null && byteCount > file.maxBytes;

  function readElementPosition(element: HTMLElement): EditorScrollPosition {
    return { element, top: element.scrollTop, left: element.scrollLeft };
  }

  function readScrollPositions(): EditorScrollPosition[] {
    // Code blocks are independent scrollers even when a wider layout currently
    // fits all their contents. Capture them before resizing can clamp offsets.
    const elements = [dialogRef.current, bodyRef.current, sourceRef.current,
      ...bodyRef.current?.querySelectorAll<HTMLElement>('[data-workspace-agents-preview] pre') ?? []];
    return elements.filter((element): element is HTMLElement => element !== null).map(readElementPosition);
  }

  function captureFullscreenScroll(positions = readScrollPositions()): void {
    fullscreenScroll.current = { view, areas: positions.map(position => ({ element: position.element,
      desired: { ...position }, applied: position, layout: elementScrollLayout(position.element) })) };
  }

  function wheelScroller(target: EventTarget | null, deltaX: number, deltaY: number): HTMLElement | null {
    if (!(target instanceof Node)) return null;
    const elements = fullscreenScroll.current?.areas.map(area => area.element)
      ?? readScrollPositions().map(position => position.element);
    // Prefer the innermost tracked area. A wheel over a code block or textarea
    // may fall through to the body/dialog only when that inner area is already
    // at its boundary.
    return [...elements].reverse().find(element => {
      if (element !== target && !element.contains(target)) return false;
      const canMoveX = deltaX < 0 ? element.scrollLeft > 0
        : deltaX > 0 ? element.scrollLeft + element.clientWidth < element.scrollWidth : false;
      const canMoveY = deltaY < 0 ? element.scrollTop > 0
        : deltaY > 0 ? element.scrollTop + element.clientHeight < element.scrollHeight : false;
      return canMoveX || canMoveY;
    }) ?? null;
  }

  function pointerHitsScrollbar(element: HTMLElement, clientX: number, clientY: number): boolean {
    const bounds = element.getBoundingClientRect();
    const scrollbarSize = parseFloat(getComputedStyle(element).getPropertyValue('--scrollbar-size')) || 0;
    const verticalSize = Math.max(bounds.width - element.clientWidth - element.clientLeft * 2, scrollbarSize);
    const horizontalSize = Math.max(bounds.height - element.clientHeight - element.clientTop * 2, scrollbarSize);
    return (element.scrollHeight > element.clientHeight
        && clientX >= bounds.right - element.clientLeft - verticalSize)
      || (element.scrollWidth > element.clientWidth
        && clientY >= bounds.bottom - element.clientTop - horizontalSize);
  }

  function cancelFrame(frame: { current: number | null }): void {
    if (frame.current !== null) window.cancelAnimationFrame(frame.current);
    frame.current = null;
  }

  function clearRestoredCaret(): void {
    restoredCaret.current = null;
    if (restoredCaretTimer.current !== null) window.clearTimeout(restoredCaretTimer.current);
    restoredCaretTimer.current = null;
  }

  function maintainRestoredCaret(): void {
    const source = restoredCaret.current;
    if (!source || source !== sourceRef.current) { clearRestoredCaret(); return; }
    revealSourceCaret(source, [bodyRef.current, dialogRef.current]);
    if (restoredCaretTimer.current !== null) window.clearTimeout(restoredCaretTimer.current);
    // macOS's native keyboard animator can resume even after an instant scroll,
    // and can emit intermediate scrollend events. Keep the correction alive
    // while scroll activity continues, rather than assuming two paints end it.
    // New reading actions release it immediately; further edits use the current
    // selection. Idle scrolling releases it too, so later programmatic or
    // accessibility scrolling remains independent.
    restoredCaretTimer.current = window.setTimeout(clearRestoredCaret, 150);
  }

  function afterScrollDelivery(frame: { current: number | null }, done: () => void): void {
    cancelFrame(frame);
    // Native caret/layout scrolling is delivered around paint. Explicit wheel,
    // touch and scrollbar gestures take precedence even during this delivery.
    frame.current = window.requestAnimationFrame(() => {
      frame.current = window.requestAnimationFrame(() => { frame.current = null; done(); });
    });
  }

  function markLayout(): void {
    layoutPending.current = true;
    afterScrollDelivery(layoutFrame, () => { layoutPending.current = false; });
  }

  function rememberSelection(context: SourceContext, source: HTMLTextAreaElement): void {
    context.start = source.selectionStart; context.end = source.selectionEnd; context.direction = source.selectionDirection;
  }

  function markCaret(source: HTMLTextAreaElement): void {
    if (restoredCaret.current === source) maintainRestoredCaret();
    else clearRestoredCaret();
    const context = sourceContext.current;
    if (!context || source.disabled) return;
    rememberSelection(context, source);
    context.intent = 'caret'; context.caretPending = true; readPending.current = false;
    readGesture.current = null;
    scrollKey.current = null;
    cancelFrame(readFrame);
    afterScrollDelivery(caretFrame, () => { if (sourceContext.current === context) context.caretPending = false; });
  }

  function observeSelection(source: HTMLTextAreaElement): void {
    if (restoredCaret.current === source) maintainRestoredCaret();
    const context = sourceContext.current;
    if (context && (source.selectionStart !== context.start || source.selectionEnd !== context.end || source.selectionDirection !== context.direction)) markCaret(source);
  }

  function requestReading(): void {
    clearRestoredCaret();
    if (!fullscreen) return;
    readPending.current = true;
    afterScrollDelivery(readFrame, () => { readPending.current = false; });
  }

  function markReading(): void {
    const context = sourceContext.current;
    const source = sourceRef.current;
    readPending.current = false;
    cancelFrame(readFrame);
    if (!context || !source) return;
    rememberSelection(context, source);
    context.intent = 'reading';
    scrollKey.current = null;
  }

  function finishReadingGesture(kind: 'pointer' | 'touch'): void {
    if (readGesture.current !== kind) return;
    updateFullscreenScroll('reading');
    readGesture.current = null; readPending.current = false;
    cancelFrame(readFrame);
  }

  function updateFullscreenScroll(origin: 'layout' | 'scroll' | 'caret' | 'reading' = 'layout'): void {
    const bookmark = fullscreenScroll.current;
    if (!bookmark || bookmark.view !== view || scrollToRestore.current) return;
    const context = sourceContext.current;
    const explicitRead = readPending.current || readGesture.current !== null || origin === 'reading';
    const automatic = origin !== 'caret' && !explicitRead && (origin === 'layout' || layoutPending.current || context?.caretPending || context?.selecting);
    let moved = false;
    for (const area of bookmark.areas) {
      const position = readElementPosition(area.element);
      const layout = elementScrollLayout(area.element);
      // Reflow can clamp or anchor offsets before the resize event is delivered.
      // Only offset changes within the same scroll geometry count as reading changes.
      if (sameScrollLayout(layout, area.layout) || explicitRead) {
        for (const axis of ['top', 'left'] as const) {
          if (position[axis] !== area.applied[axis] && !automatic) { area.desired[axis] = position[axis]; moved = true; }
        }
      }
      area.applied = position;
      area.layout = layout;
    }
    // Delayed native scroll events can outlive an edit or selection change.
    // Only a new reading action may replace an existing caret intent.
    if (moved && origin !== 'caret' && (explicitRead || context?.intent !== 'caret')) markReading();
  }

  function changeView(next: 'source' | 'preview'): void {
    if (next === view) return;
    clearRestoredCaret();
    fullscreenScroll.current = null;
    setView(next);
  }

  function toggleFullscreen(focusSource = false): void {
    clearRestoredCaret();
    let positions = readScrollPositions();
    const source = sourceRef.current;
    let revealCaret = false;
    if (!fullscreen) captureFullscreenScroll(positions);
    else {
      updateFullscreenScroll(readPending.current || readGesture.current ? 'scroll' : 'layout');
      if (source) observeSelection(source);
      revealCaret = sourceContext.current?.intent === 'caret';
      const bookmark = fullscreenScroll.current;
      if (bookmark?.view === view) positions = bookmark.areas.map(area => ({ ...area.desired }));
      fullscreenScroll.current = null;
    }
    scrollToRestore.current = { positions, focusSource, revealCaret };
    setFullscreen(value => !value);
  }

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!fullscreen || !dialog) return;
    // Mobile keyboards can shrink the visual viewport without changing dvh.
    const viewport = window.visualViewport;
    const apply = () => {
      markLayout();
      updateFullscreenScroll();
      // Chromium mobile emulation can keep visualViewport.width at the previous
      // orientation for a window resize while scale=1. At the unzoomed origin,
      // innerWidth is the authoritative width; zoom/pan uses the visual width.
      const viewportWidth = viewport?.scale === 1 && viewport.offsetLeft === 0
        ? window.innerWidth : viewport?.width ?? window.innerWidth;
      dialog.style.setProperty('--workspace-agents-viewport-top', `${viewport?.offsetTop ?? 0}px`);
      dialog.style.setProperty('--workspace-agents-viewport-left', `${viewport?.offsetLeft ?? 0}px`);
      dialog.style.setProperty('--workspace-agents-viewport-width', `${viewportWidth}px`);
      dialog.style.setProperty('--workspace-agents-viewport-height', `${viewport?.height ?? window.innerHeight}px`);
      updateFullscreenScroll();
    };
    apply();
    viewport?.addEventListener('resize', apply);
    viewport?.addEventListener('scroll', apply);
    window.addEventListener('resize', apply);
    return () => {
      viewport?.removeEventListener('resize', apply);
      viewport?.removeEventListener('scroll', apply);
      window.removeEventListener('resize', apply);
      dialog.style.removeProperty('--workspace-agents-viewport-top');
      dialog.style.removeProperty('--workspace-agents-viewport-left');
      dialog.style.removeProperty('--workspace-agents-viewport-width');
      dialog.style.removeProperty('--workspace-agents-viewport-height');
    };
  }, [fullscreen, view]);

  useLayoutEffect(() => {
    const position = scrollToRestore.current;
    if (!position) return;
    scrollToRestore.current = null;
    // Resize the same DOM nodes: draft, selection and native undo history survive.
    if (position.focusSource) sourceRef.current?.focus({ preventScroll: true });
    for (const area of position.positions) area.element.scrollTo({ left: area.left, top: area.top, behavior: 'instant' });
    if (position.revealCaret && sourceRef.current) {
      restoredCaret.current = sourceRef.current;
      maintainRestoredCaret();
    }
    if (fullscreen && fullscreenScroll.current) {
      for (const area of fullscreenScroll.current.areas) {
        area.applied = readElementPosition(area.element);
        area.layout = elementScrollLayout(area.element);
      }
    }
  }, [fullscreen]);

  useLayoutEffect(() => {
    cancelFrame(caretFrame); cancelFrame(readFrame);
    readPending.current = false;
    readGesture.current = null;
    scrollKey.current = null;
    const source = sourceRef.current;
    sourceContext.current = fullscreen && !loading && source
      ? { start: source.selectionStart, end: source.selectionEnd, direction: source.selectionDirection,
        intent: 'preserve', caretPending: false, selecting: false }
      : null;
    // A rebuilt view starts a new bookmark and interaction context. Loading can
    // replace the placeholder with a textarea/preview without clearing the
    // placeholder bookmark, so compare the actual nodes rather than null alone.
    if (fullscreen && !loading) {
      const positions = readScrollPositions();
      const areas = fullscreenScroll.current?.areas;
      if (!areas || areas.length !== positions.length
        || positions.some((position, index) => areas[index]?.element !== position.element)) {
        captureFullscreenScroll(positions);
      }
    }
  }, [fullscreen, view, loading]);

  useEffect(() => () => { cancelFrame(caretFrame); cancelFrame(layoutFrame); cancelFrame(readFrame); clearRestoredCaret(); }, []);

  useEffect(() => {
    if (!fullscreen) return;
    // A scrollbar/selection gesture can finish outside the dialog or lose the
    // window's focus. Do not leave its reading-origin override alive afterwards.
    const release = () => {
      if (sourceContext.current?.selecting && sourceRef.current) { sourceContext.current.selecting = false; markCaret(sourceRef.current); }
      finishReadingGesture('pointer');
    };
    const cancel = () => { if (sourceContext.current) sourceContext.current.selecting = false; finishReadingGesture('pointer'); };
    const blur = () => { cancel(); finishReadingGesture('touch'); };
    const focus = () => { markLayout(); updateFullscreenScroll(); };
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', cancel, true);
    window.addEventListener('blur', blur);
    window.addEventListener('focus', focus);
    return () => {
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', cancel, true);
      window.removeEventListener('blur', blur);
      window.removeEventListener('focus', focus);
    };
  }, [fullscreen, view]);

  function errorKey(code: unknown): string {
    const known = ['host_admin_required', 'workspace_unconfigured', 'workspace_ambiguous', 'workspace_unavailable',
      'workspace_changed', 'agents_changed', 'agents_busy', 'agents_too_large', 'agents_not_utf8',
      'agents_unreadable', 'agents_unsafe', 'control_csrf_invalid', 'control_origin_forbidden', 'bot_not_found'];
    return known.includes(String(code)) ? `workspaceAgents.error.${code}` : 'workspaceAgents.error.unavailable';
  }

  function responseError(body: unknown): string {
    return errorKey(body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined);
  }

  useEffect(() => {
    let active = true;
    void sendJson<unknown>('GET', url).then(result => {
      if (!active) return;
      if (result.ok && validSnapshot(result.body)) {
        setFile(result.body);
        setDraft(editableText(result.body.content));
        if (!result.body.exists) setView('source');
      } else setNotice({ key: responseError(result.body) });
    }).catch(() => { if (active) setNotice({ key: 'workspaceAgents.error.unavailable' }); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [url]);

  useEffect(() => {
    if (!dirty && !busy) return;
    const cleanup = setLeaveGuard(() => ({ title: tr('workspaceAgents.discardTitle'), message: tr('workspaceAgents.discard'), confirmLabel: tr('workspaceAgents.discardConfirm') }));
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', beforeUnload);
    return () => { cleanup(); window.removeEventListener('beforeunload', beforeUnload); };
  }, [dirty, busy, tr]);

  async function canDiscard(): Promise<boolean> {
    return !dirty || await confirm({ title: tr('workspaceAgents.discardTitle'), message: tr('workspaceAgents.discard'),
      confirmLabel: tr('workspaceAgents.discardConfirm'), danger: true });
  }

  async function reload(): Promise<void> {
    if (busy || loading || !await canDiscard()) return;
    clearRestoredCaret();
    // Loading remounts the editor; a bookmark from the previous contents is obsolete.
    fullscreenScroll.current = null;
    setLoading(true);
    setNotice(null);
    try {
      const result = await sendJson<unknown>('GET', url);
      if (result.ok && validSnapshot(result.body)) {
        setFile(result.body);
        setDraft(editableText(result.body.content));
        if (!result.body.exists) setView('source');
      } else setNotice({ key: responseError(result.body) });
    } catch { setNotice({ key: 'workspaceAgents.error.unavailable' }); }
    finally { setLoading(false); }
  }

  async function save(): Promise<void> {
    if (!file || busy || loading || oversized || !canSave) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await sendJson<unknown>('PUT', url,
        { content: draft, revision: file.revision, directoryRevision: file.directoryRevision, expectedContent: saveContent }, controlCsrfHeaders());
      if (result.ok && validSnapshot(result.body) && result.body.exists
        && result.body.path === file.path && result.body.directoryRevision === file.directoryRevision
        && result.body.content === saveContent) {
        setFile(result.body);
        setDraft(editableText(result.body.content));
        setNotice({ key: 'workspaceAgents.saved', ok: true });
      } else setNotice({ key: responseError(result.body) });
    } catch { setNotice({ key: 'workspaceAgents.error.unavailable' }); }
    finally { setBusy(false); }
  }

  function requestClose(): void {
    if (imeEscapeGuard.current) {
      imeEscapeGuard.current = false;
      return;
    }
    if (fullscreen) toggleFullscreen();
    else if (!busy) void canDiscard().then(ok => { if (ok) props.onClose(); });
  }

  const fullscreenLabel = tr(fullscreen ? 'workspaceAgents.restore' : 'workspaceAgents.fullscreen');
  return <ModalDialog open dialogRef={dialogRef} className={`workspace-agents-dialog${fullscreen ? ' is-fullscreen' : ''}`} aria-labelledby={titleId} backdropClose={false}
    onRequestClose={requestClose}
    onWheel={event => {
      if (!event.defaultPrevented && !event.ctrlKey && !event.metaKey
        && wheelScroller(event.target, event.deltaX, event.deltaY)) requestReading();
    }}
    onTouchMoveCapture={event => {
      if (sourceContext.current) sourceContext.current.selecting = false;
      if (event.touches.length === 1) { readGesture.current = 'touch'; requestReading(); }
      else { readGesture.current = null; readPending.current = false; cancelFrame(readFrame); }
    }}
    onTouchEndCapture={event => { if (!event.touches.length) finishReadingGesture('touch'); }}
    onTouchCancelCapture={() => {
      if (sourceContext.current) sourceContext.current.selecting = false;
      finishReadingGesture('touch');
    }}
    onPointerDownCapture={event => {
      if (event.target === dialogRef.current || event.target === bodyRef.current) clearRestoredCaret();
      const area = fullscreenScroll.current?.areas.find(area => area.element === event.target);
      if (fullscreen && event.pointerType !== 'touch' && event.button === 0 && area
        && pointerHitsScrollbar(area.element, event.clientX, event.clientY)) {
        readGesture.current = 'pointer';
        requestReading();
      }
    }}
    onPointerUpCapture={() => {
      if (sourceContext.current?.selecting && sourceRef.current) { sourceContext.current.selecting = false; markCaret(sourceRef.current); }
      finishReadingGesture('pointer');
    }}
    onPointerCancelCapture={() => { if (sourceContext.current) sourceContext.current.selecting = false; finishReadingGesture('pointer'); }}
    onScrollCapture={event => {
      if (restoredCaret.current && (event.target === sourceRef.current || event.target === bodyRef.current || event.target === dialogRef.current)) maintainRestoredCaret();
      if (fullscreenScroll.current?.areas.some(area => area.element === event.target)) updateFullscreenScroll('scroll');
    }}
    onKeyDown={event => {
      if (event.key === 'Escape' || event.key === 'Tab') clearRestoredCaret();
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // While an IME composition is active (Chinese/Japanese input), Escape
      // cancels the candidate window and belongs to the input method: skip the
      // restore/close action without touching the key's default processing.
      // keyCode 229 (PROCESS) is the legacy composition marker some platforms
      // report on the composition-cancel Escape with isComposing still false;
      // command-palette's Escape guard excludes the same shape. Arm the
      // one-shot guard first, because the key's default action can still fire
      // the native <dialog> cancel, which ModalDialog forwards to
      // requestClose() on a separate path.
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
        imeEscapeGuard.current = true;
        window.setTimeout(() => { imeEscapeGuard.current = false; }, 0);
        return;
      }
      // Intercept before the native close watcher: repeated Esc can otherwise
      // produce a non-cancelable cancel event and bypass the draft/busy guard.
      event.preventDefault();
      event.stopPropagation();
      requestClose();
    }}>
    <header className="workspace-agents-header">
      <h3 id={titleId}>AGENTS.md <InfoTip>{tr('workspaceAgents.help')}</InfoTip></h3>
      <div className="workspace-agents-header-actions">
        <RefreshIconButton label={tr('workspaceAgents.reload')} disabled={busy || loading} onClick={() => void reload()} />
        <IconTip label={fullscreenLabel}>
          <button type="button" className="workspace-agents-fullscreen" aria-label={fullscreenLabel} aria-pressed={fullscreen}
            onClick={event => toggleFullscreen((event?.detail ?? 0) > 0 && view === 'source')}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d={fullscreen ? 'M1.5 5.5h4v-4M10.5 1.5v4h4M14.5 10.5h-4v4M5.5 14.5v-4h-4' : 'M5.5 1.5h-4v4M10.5 1.5h4v4M14.5 10.5v4h-4M5.5 14.5h-4v-4'} />
            </svg>
          </button>
        </IconTip>
      </div>
    </header>
    {file && <div className="workspace-agents-meta">
      <OverflowText text={file.path} textClassName="workspace-agents-path" />
      <span>{tr(file.exists ? 'workspaceAgents.exists' : 'workspaceAgents.missing')}</span>
      {props.autoWorktree && <span>{tr('workspaceAgents.worktree')}</span>}
    </div>}
    <div className="workspace-agents-tabs" role="group" aria-label={tr('workspaceAgents.view')}>
      <button type="button" aria-pressed={view === 'preview'} disabled={!file || loading} onClick={() => changeView('preview')}>{tr('workspaceAgents.preview')}</button>
      <button type="button" data-workspace-agents-view="source" aria-pressed={view === 'source'} disabled={!file || loading}
        onClick={() => changeView('source')}>{tr('workspaceAgents.source')}</button>
    </div>
    <div className="workspace-agents-body" ref={bodyRef}>
      {loading ? <LoadingState compact label={tr('common.loading')} /> : file ? view === 'source'
        ? <textarea ref={sourceRef} data-workspace-agents-source aria-label={tr('workspaceAgents.source')} spellCheck={false} value={draft} disabled={busy}
          onSelect={event => observeSelection(event.currentTarget)}
          onPointerDown={event => {
            const source = event.currentTarget;
            const bounds = source.getBoundingClientRect();
            const scrollbar = pointerHitsScrollbar(source, event.clientX, event.clientY);
            if (scrollbar && event.pointerType !== 'touch' && event.button === 0) { readGesture.current = 'pointer'; requestReading(); }
            // Overlay scrollbars occupy padding inside the client area. They
            // must remain reading gestures rather than text-selection gestures.
            if (!scrollbar && event.clientX < bounds.left + source.clientLeft + source.clientWidth && event.clientY < bounds.top + source.clientTop + source.clientHeight) {
              if (event.pointerType !== 'touch' && event.button === 0) markCaret(source);
              if (sourceContext.current && !source.disabled && (event.pointerType === 'touch' || event.button === 0)) sourceContext.current.selecting = true;
            }
          }}
          onChange={event => {
            markCaret(event.currentTarget);
            // Typing can grow the scroll contents and move the caret viewport.
            // Accept that known input before classifying subsequent native scroll events.
            if (fullscreenScroll.current?.view === 'source') {
              const area = fullscreenScroll.current.areas.find(area => area.element === event.currentTarget);
              if (area) area.layout = elementScrollLayout(event.currentTarget);
              updateFullscreenScroll('caret');
            }
            setDraft(event.currentTarget.value); setNotice(null);
          }}
          onKeyDown={event => {
            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)
              || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a')) {
              const context = sourceContext.current;
              if (context || restoredCaret.current === event.currentTarget) {
                // Page/Home/End and modified arrows can scroll without moving
                // the selection (platform dependent). Wait for the native result
                // before replacing the latest reading/caret intent.
                if (context) {
                  context.caretPending = true;
                  afterScrollDelivery(caretFrame, () => { if (sourceContext.current === context) context.caretPending = false; });
                }
                scrollKey.current = { context, start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd,
                  direction: event.currentTarget.selectionDirection, top: event.currentTarget.scrollTop,
                  mayScroll: ['PageUp', 'PageDown', 'Home', 'End'].includes(event.key) || (event.ctrlKey && !event.shiftKey && ['ArrowUp', 'ArrowDown'].includes(event.key)) };
              }
            }
            if ((event.ctrlKey || event.metaKey) && event.key === 's') { event.preventDefault(); void save(); }
          }}
          onKeyUp={event => {
            const key = scrollKey.current;
            const source = event.currentTarget;
            if (key && key.context === sourceContext.current) {
              scrollKey.current = null;
              if (source.selectionStart !== key.start || source.selectionEnd !== key.end || source.selectionDirection !== key.direction) markCaret(source);
              else if (key.mayScroll || source.scrollTop !== key.top) {
                requestReading();
                if (source.scrollTop !== key.top) { updateFullscreenScroll('reading'); markReading(); }
              }
            }
          }} />
        : <div className="workspace-agents-preview" data-workspace-agents-preview>
          {draft.trim() ? <AgentsPreviewHtml html={previewMarkdownHtml(draft)} /> : <p>{tr('workspaceAgents.empty')}</p>}
        </div>
        : null}
    </div>
    <div className="workspace-agents-status" aria-live="polite">
      {notice && <span role={notice.ok ? 'status' : 'alert'} className={notice.ok ? 'hint-ok' : 'hint-warn-inline'}>{tr(notice.key)}</span>}
      {oversized && <span role="alert" className="hint-warn-inline">{tr('workspaceAgents.error.agents_too_large')}</span>}
      {file && <span className="workspace-agents-count">{tr('workspaceAgents.bytes', { count: byteCount, max: file.maxBytes })}</span>}
    </div>
    <footer className="workspace-agents-actions">
      <button type="button" disabled={busy} onClick={() => { void canDiscard().then(ok => { if (ok) props.onClose(); }); }}>{tr('workspaceAgents.close')}</button>
      <button type="button" className="primary" data-action="save-workspace-agents" disabled={!canSave || loading || busy || oversized}
        onClick={() => void save()}>{tr(busy ? 'workspaceAgents.saving' : file?.exists ? 'workspaceAgents.save' : 'workspaceAgents.create')}</button>
    </footer>
  </ModalDialog>;
}

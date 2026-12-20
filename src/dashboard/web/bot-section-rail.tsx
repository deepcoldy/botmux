import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useT } from './react-hooks.js';

export interface SectionRailItem {
  id: string;
  label: string;
  target: HTMLElement;
}

const HEADING_SKIP_SELECTOR = '.bd-info-tip, .info-tip, .bd-disclosure-count, button, [aria-hidden="true"]';
const SCROLL_KEYS = new Set(['End', 'Home', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', ' ']);

/** Extract clean plain text from a section heading, stripping help icons/buttons/counts. */
export function extractSectionRailTitle(heading: HTMLElement | null | undefined): string {
  if (!heading) return '';
  const fieldTitle = heading.querySelector<HTMLElement>('.bd-field-title-text');
  if (fieldTitle?.textContent?.trim()) {
    return fieldTitle.textContent.replace(/\s+/g, ' ').trim();
  }
  const doc = heading.ownerDocument;
  if (!doc || typeof NodeFilter === 'undefined') {
    return (heading.textContent ?? '').replace(/\s+/g, ' ').trim();
  }
  const parts: string[] = [];
  const walker = doc.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const parent: HTMLElement | null = node.parentElement;
    if (parent && parent !== heading) {
      const skipped: Element | null = parent.closest(HEADING_SKIP_SELECTOR);
      if (skipped && skipped !== heading && heading.contains(skipped)) continue;
      const hidden: Element | null = parent.closest('[hidden]');
      if (hidden && hidden !== heading && heading.contains(hidden)) continue;
    }
    if (node.textContent) parts.push(node.textContent);
  }
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function findDirectHeading(container: HTMLElement): HTMLElement | null {
  const candidates = [
    ':scope > .bd-section-title',
    ':scope > h3',
    ':scope > .bd-group-label',
    ':scope > details > summary .bd-section-title',
    ':scope > details > summary h3',
    ':scope > summary .bd-section-title',
    ':scope > summary h3',
  ];
  for (const selector of candidates) {
    const found = container.querySelector<HTMLElement>(selector);
    if (found && !found.hidden) return found;
  }
  return null;
}

function findTileHeading(tile: HTMLElement): HTMLElement | null {
  const directCandidates = [
    ':scope > .bd-section > .bd-section-title',
    ':scope > .bd-section > h3',
    ':scope > .bd-section > details > summary .bd-section-title',
    ':scope > .bd-section > details > summary h3',
    ':scope > details > summary .bd-section-title',
    ':scope > details > summary h3',
    ':scope > .bd-section-title',
    ':scope > h3',
    ':scope > .bd-group-label',
  ];
  for (const selector of directCandidates) {
    const found = tile.querySelector<HTMLElement>(selector);
    if (found && !found.hidden) return found;
  }
  const fallback = tile.querySelectorAll<HTMLElement>('.bd-section-title, h3');
  for (const heading of fallback) {
    if (heading.hidden) continue;
    const hiddenAncestor = heading.closest('[hidden]');
    if (hiddenAncestor && hiddenAncestor !== tile && tile.contains(hiddenAncestor)) continue;
    const subsection = heading.closest('.bd-subsection');
    if (subsection && tile.contains(subsection)) continue;
    const details = heading.closest('details');
    if (details && tile.contains(details) && !heading.closest('summary')) continue;
    return heading;
  }
  return null;
}

function isHiddenNode(el: HTMLElement): boolean {
  if (el.hidden || el.style.display === 'none') return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    if (window.getComputedStyle(el).display === 'none') return true;
  }
  return false;
}

/** Collect visible top-level section anchors inside a 1B single-column grid. */
export function collectSectionRailItems(grid: HTMLElement): SectionRailItem[] {
  const items: SectionRailItem[] = [];
  const usedIds = new Set<string>();
  const uniqueId = (base: string): string => {
    let candidate = base;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `${base}-${suffix++}`;
    }
    usedIds.add(candidate);
    return candidate;
  };

  for (const child of Array.from(grid.children)) {
    if (!(child instanceof HTMLElement) || isHiddenNode(child)) continue;
    if (child.childElementCount === 0 && !child.textContent?.trim()) continue;

    if (child.classList.contains('bd-mention-group')) {
      const label = extractSectionRailTitle(child.querySelector<HTMLElement>(':scope > .bd-group-label'));
      if (label) {
        items.push({ id: uniqueId(child.id || 'bd-section-feishu-mention'), label, target: child });
      }
      continue;
    }

    if (!child.classList.contains('bd-tile')) continue;

    const directSections = Array.from(child.children).filter(
      (node): node is HTMLElement => node instanceof HTMLElement && node.classList.contains('bd-section') && !isHiddenNode(node),
    );
    if (directSections.length >= 2) {
      let added = 0;
      for (let index = 0; index < directSections.length; index++) {
        const sec = directSections[index]!;
        const label = extractSectionRailTitle(findDirectHeading(sec));
        if (!label) continue;
        const baseId = added === 0 && child.id ? child.id : `${child.id || 'section'}:${index}`;
        items.push({ id: uniqueId(baseId), label, target: added === 0 ? child : sec });
        added += 1;
      }
      if (added > 0) continue;
    }

    const label = extractSectionRailTitle(findTileHeading(child));
    if (label) {
      items.push({ id: uniqueId(child.id || `section-${items.length}`), label, target: child });
    }
  }
  return items;
}

function sameRailItems(prev: readonly SectionRailItem[], next: readonly SectionRailItem[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (prev[i]!.id !== next[i]!.id || prev[i]!.label !== next[i]!.label || prev[i]!.target !== next[i]!.target) {
      return false;
    }
  }
  return true;
}

function isScrollableElement(el: HTMLElement | null): el is HTMLElement {
  if (!el || typeof window === 'undefined') return false;
  const style = window.getComputedStyle(el);
  const overflowY = style.overflowY;
  return (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay')
    && el.scrollHeight > el.clientHeight + 1;
}

function measureStickyChromeHeight(grid: HTMLElement): number {
  const chrome = grid.closest<HTMLElement>('.bd-profile')?.querySelector<HTMLElement>('.bd-profile-chrome');
  if (!chrome || typeof window === 'undefined') return 0;
  return window.getComputedStyle(chrome).position === 'sticky' ? chrome.offsetHeight : 0;
}

export function useSectionRail(
  gridRef: RefObject<HTMLDivElement | null>,
  layoutRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  depsKey: string,
): {
  items: readonly SectionRailItem[];
  activeId: string | null;
  selectItem(item: SectionRailItem): void;
} {
  const [items, setItems] = useState<readonly SectionRailItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const itemsRef = useRef<readonly SectionRailItem[]>(items);
  itemsRef.current = items;
  const clickLockRef = useRef<{ id: string; until: number } | null>(null);
  const lockTimerRef = useRef<number | null>(null);

  const clearClickLock = useCallback(() => {
    clickLockRef.current = null;
    if (lockTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(lockTimerRef.current);
      lockTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearClickLock, [clearClickLock]);

  const syncChromeVar = useCallback((grid: HTMLElement) => {
    const layout = layoutRef.current;
    if (!layout || typeof window === 'undefined') return 0;
    const height = measureStickyChromeHeight(grid);
    if (height > 0) layout.style.setProperty('--bd-chrome-h', `${height}px`);
    return height;
  }, [layoutRef]);

  const computeActiveFromScroll = useCallback(() => {
    const grid = gridRef.current;
    const currentItems = itemsRef.current;
    if (!enabled || !grid || currentItems.length < 2 || typeof window === 'undefined') return;
    if (grid.closest('[hidden]')) return;
    const lock = clickLockRef.current;
    if (lock) {
      if (performance.now() < lock.until && currentItems.some(item => item.id === lock.id)) {
        setActiveId(lock.id);
        return;
      }
      clickLockRef.current = null;
    }

    const scroller = grid.closest<HTMLElement>('.bd-detail');
    const useScroller = isScrollableElement(scroller);
    const chromeHeight = syncChromeVar(grid);
    const topOrigin = useScroller ? scroller.getBoundingClientRect().top : 0;
    const anchorY = topOrigin + chromeHeight + 40;

    const atBottom = useScroller
      ? scroller.scrollTop > 4 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4
      : (window.scrollY > 4 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4);
    if (atBottom) {
      setActiveId(currentItems[currentItems.length - 1]!.id);
      return;
    }

    let nextActive = currentItems[0]!.id;
    for (const item of currentItems) {
      if (item.target.getBoundingClientRect().top <= anchorY) {
        nextActive = item.id;
      } else {
        break;
      }
    }
    setActiveId(nextActive);
  }, [enabled, gridRef, syncChromeVar]);

  useLayoutEffect(() => {
    clearClickLock();
    if (!enabled) {
      itemsRef.current = [];
      setItems(prev => (prev.length === 0 ? prev : []));
      setActiveId(prev => (prev === null ? prev : null));
      return;
    }
    const grid = gridRef.current;
    if (!grid) return;

    const sync = () => {
      syncChromeVar(grid);
      const next = collectSectionRailItems(grid);
      itemsRef.current = next;
      if (next.length < 2 || (clickLockRef.current && !next.some(item => item.id === clickLockRef.current!.id))) {
        clearClickLock();
      }
      setItems(prev => (sameRailItems(prev, next) ? prev : next));
      setActiveId(prev => {
        if (next.length === 0) return null;
        if (prev && next.some(item => item.id === prev)) return prev;
        return next[0]!.id;
      });
    };

    sync();
    if (typeof MutationObserver === 'undefined') return;

    let rafId = 0;
    const scheduleSync = () => {
      if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
        sync();
        return;
      }
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        sync();
        computeActiveFromScroll();
      });
    };

    const observer = new MutationObserver(scheduleSync);
    observer.observe(grid, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class'], characterData: true });

    const panel = grid.closest<HTMLElement>('[role="tabpanel"]');
    let panelObserver: MutationObserver | null = null;
    if (panel) {
      panelObserver = new MutationObserver(scheduleSync);
      panelObserver.observe(panel, { attributes: true, attributeFilter: ['hidden'] });
    }

    return () => {
      if (rafId && typeof window !== 'undefined') window.cancelAnimationFrame(rafId);
      observer.disconnect();
      panelObserver?.disconnect();
    };
  }, [enabled, gridRef, depsKey, syncChromeVar, computeActiveFromScroll, clearClickLock]);

  useEffect(() => {
    if (!enabled || items.length < 2 || typeof window === 'undefined') {
      clearClickLock();
      return;
    }
    const grid = gridRef.current;
    if (!grid) return;

    const scroller = grid.closest<HTMLElement>('.bd-detail');
    const chrome = grid.closest<HTMLElement>('.bd-profile')?.querySelector<HTMLElement>('.bd-profile-chrome');
    let rafId = 0;
    const onScroll = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        computeActiveFromScroll();
      });
    };
    const onResize = () => {
      syncChromeVar(grid);
      computeActiveFromScroll();
    };
    // A user scroll intent clears the click lock immediately, but the only
    // trailing recompute was the lock timer we just cancelled. If the input
    // produces no scroll event (e.g. End/ArrowDown already at the boundary),
    // schedule one rAF recompute so aria-current still reconciles to position.
    let intentRaf = 0;
    const scheduleIntentRecompute = () => {
      if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
        computeActiveFromScroll();
        return;
      }
      if (intentRaf) window.cancelAnimationFrame(intentRaf);
      intentRaf = window.requestAnimationFrame(() => {
        intentRaf = 0;
        computeActiveFromScroll();
      });
    };
    const onUserScrollIntent = () => {
      if (!clickLockRef.current) return;
      clearClickLock();
      scheduleIntentRecompute();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!clickLockRef.current) return;
      if (event.target instanceof Element && event.target.closest('[data-bd-section-rail]')) return;
      clearClickLock();
      scheduleIntentRecompute();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!clickLockRef.current || !SCROLL_KEYS.has(event.key)) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target && (target.isContentEditable || target.matches('input, textarea, select'))) return;
      if (event.key === ' ' && target?.matches('button, a, [role="button"]')) return;
      clearClickLock();
      scheduleIntentRecompute();
    };

    scroller?.addEventListener('scroll', onScroll, { passive: true });
    scroller?.addEventListener('wheel', onUserScrollIntent, { passive: true });
    scroller?.addEventListener('touchmove', onUserScrollIntent, { passive: true });
    scroller?.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('wheel', onUserScrollIntent, { passive: true });
    window.addEventListener('touchmove', onUserScrollIntent, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('keydown', onKeyDown, { passive: true });
    window.addEventListener('resize', onResize, { passive: true });

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      syncChromeVar(grid);
    }) : null;
    if (ro && chrome) ro.observe(chrome);

    computeActiveFromScroll();

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      if (intentRaf) window.cancelAnimationFrame(intentRaf);
      scroller?.removeEventListener('scroll', onScroll);
      scroller?.removeEventListener('wheel', onUserScrollIntent);
      scroller?.removeEventListener('touchmove', onUserScrollIntent);
      scroller?.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('wheel', onUserScrollIntent);
      window.removeEventListener('touchmove', onUserScrollIntent);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
      ro?.disconnect();
    };
  }, [enabled, items, gridRef, computeActiveFromScroll, syncChromeVar, clearClickLock]);

  const selectItem = useCallback((item: SectionRailItem) => {
    setActiveId(item.id);
    if (typeof window === 'undefined') return;
    const grid = gridRef.current;
    const chromeHeight = grid ? syncChromeVar(grid) : 45;
    const stickyOffset = chromeHeight + 18;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const behavior: ScrollBehavior = reduced ? 'instant' : 'smooth';
    const lockMs = reduced ? 500 : 900;
    clearClickLock();
    clickLockRef.current = { id: item.id, until: performance.now() + lockMs };
    lockTimerRef.current = window.setTimeout(() => {
      lockTimerRef.current = null;
      clickLockRef.current = null;
      computeActiveFromScroll();
    }, lockMs);

    const scroller = grid?.closest<HTMLElement>('.bd-detail') ?? null;
    if (isScrollableElement(scroller)) {
      const scrollerRect = scroller.getBoundingClientRect();
      const targetRect = item.target.getBoundingClientRect();
      const nextTop = Math.max(0, scroller.scrollTop + (targetRect.top - scrollerRect.top) - stickyOffset);
      scroller.scrollTo({ top: nextTop, behavior });
    } else {
      item.target.style.scrollMarginTop = `${stickyOffset}px`;
      item.target.scrollIntoView({ behavior, block: 'start' });
    }
  }, [gridRef, syncChromeVar, clearClickLock, computeActiveFromScroll]);

  return { items, activeId, selectItem };
}

export function BotSectionRail(props: {
  items: readonly SectionRailItem[];
  activeId: string | null;
  onSelect(item: SectionRailItem): void;
}) {
  const tr = useT();
  if (props.items.length < 2) return null;
  const title = tr('botDefaults.railTitle');
  return (
    <nav className="bd-section-rail" aria-label={title} data-bd-section-rail>
      <p className="bd-section-rail-title">{title}</p>
      <ul className="bd-section-rail-list">
        {props.items.map(item => {
          const active = item.id === props.activeId;
          return (
            <li key={item.id} className="bd-section-rail-entry">
              <button
                type="button"
                className={`bd-section-rail-item${active ? ' is-active' : ''}`}
                aria-current={active ? 'location' : undefined}
                data-rail-target={item.id}
                title={item.label}
                onClick={() => props.onSelect(item)}
              >
                {item.label}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

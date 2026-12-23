import { useRef, type ReactNode, type Ref } from 'react';

/**
 * Mount a tab on its first visit, then retain its editor state while hidden.
 *
 * 默认是页内分类的 `tabpanel`，关联 `bd-tab-<id>` 这个 tab。若入口已经移出
 * tablist（如 Oncall 是导航末端的独立工作台动作），传 `role="region"` 并给
 * `ariaLabel`：此时面板与任何 tab 都没有控件关系，不能再挂 tabpanel 语义。
 */
export function LazyTabPanel(props: {
  id: string;
  active: boolean;
  children: ReactNode;
  panelRef?: Ref<HTMLDivElement>;
  role?: 'tabpanel' | 'region';
  ariaLabel?: string;
}) {
  const visited = useRef(false);
  if (props.active) visited.current = true;
  const isTabPanel = (props.role ?? 'tabpanel') === 'tabpanel';
  return <div ref={props.panelRef} id={`bd-panel-${props.id}`} role={props.role ?? 'tabpanel'}
    aria-labelledby={isTabPanel ? `bd-tab-${props.id}` : undefined}
    aria-label={isTabPanel ? undefined : props.ariaLabel}
    className="bd-tab-panel" hidden={!props.active}>
    {visited.current ? props.children : null}
  </div>;
}

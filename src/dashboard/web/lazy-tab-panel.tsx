import { useRef, type ReactNode, type Ref } from 'react';

/** Mount a tab on its first visit, then retain its editor state while hidden. */
export function LazyTabPanel(props: { id: string; active: boolean; children: ReactNode; panelRef?: Ref<HTMLDivElement> }) {
  const visited = useRef(false);
  if (props.active) visited.current = true;
  return <div ref={props.panelRef} id={`bd-panel-${props.id}`} role="tabpanel" aria-labelledby={`bd-tab-${props.id}`}
    className="bd-tab-panel" hidden={!props.active}>
    {visited.current ? props.children : null}
  </div>;
}

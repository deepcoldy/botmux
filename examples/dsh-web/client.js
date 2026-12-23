window.__ModuleLoader__.load({
  id: 'botmux-dsh-web-bridge',
  factory: () => ({
    inject: ['uiWorkspace', 'sessions', 'workspaces', 'layout'],
    apply(ctx) {
      const sessions = new URLSearchParams(window.location.search).getAll('botmuxSession');
      const target = sessions.length === 1 ? sessions[0] : '';
      if (!/^session-[A-Za-z0-9_-]{1,160}$/.test(target)) return;
      ctx.effect(() => {
        const catalog = ctx.sessions.list;
        const workspaces = ctx.workspaces.list;
        const open = () => {
          const workspace = workspaces.getSnapshot();
          const session = catalog.getSnapshot();
          if (workspace.phase !== 'ready' || session.phase !== 'ready' || !session.ids.includes(target)) return;
          unsubscribe();
          if (!workspace.archivedSessionIds.includes(target)) {
            // The UI can still be restoring its own selection on cold load.
            ctx.layout.beginNavigation();
            ctx.uiWorkspace.openSession(target);
          }
        };
        const disposeSessions = catalog.subscribe(open);
        const disposeWorkspaces = workspaces.subscribe(open);
        const unsubscribe = () => { disposeSessions(); disposeWorkspaces(); };
        open();
        return unsubscribe;
      });
    },
  }),
});

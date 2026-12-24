export const name = 'botmux-dsh-web-bridge';
export const inject = ['webServer'];

export function apply(ctx) {
  // Start a same-site navigation so a previously issued SameSite=Strict cookie
  // reaches DSH even when BotMux runs on a different site. The root handles auth.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/botmux-session', auth: 'anonymous',
    async resource(request) {
      const sessions = new URL(request.url).searchParams.getAll('botmuxSession');
      const headers = {
        'cache-control': 'no-store',
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        'referrer-policy': 'no-referrer',
      };
      if (sessions.length !== 1 || !/^session-[A-Za-z0-9_-]{1,160}$/.test(sessions[0])) {
        return new Response('Invalid session', { status: 400, headers });
      }
      const target = `./?${new URLSearchParams({ botmuxSession: sessions[0] })}`;
      return new Response(`<!doctype html><meta charset="utf-8"><title>DeepSeek Harness</title><meta http-equiv="refresh" content="0; url=${target}"><a href="${target}">Open DSH session</a>`, { headers });
    },
  }));
}

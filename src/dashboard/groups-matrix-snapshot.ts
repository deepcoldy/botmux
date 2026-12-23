export interface GroupMatrixChat {
  chatId: string;
  name?: string;
  avatar?: string;
  [key: string]: unknown;
}

export interface GroupsMatrix {
  chats: GroupMatrixChat[];
  bots: unknown[];
  unavailableBotIds?: string[];
}

export interface GroupPresentation {
  chatId: string;
  name?: string;
  avatar?: string;
}

export interface CompactGroupsSnapshot {
  chats: GroupPresentation[];
}

/**
 * `?view=names` 的响应形状：**名称/头像专用**投影。
 *
 * 与 {@link CompactGroupsSnapshot} 的关键区别是它**带 `bots`**。
 * `compact` 只有 `chats`（会话名称回填用），而 `loadNameMaps()`（web/ui.ts）
 * 恰恰是读 `data.bots` 拿 bot 名称与头像的——所以名称/头像链路**不能**复用
 * `compact`，否则 56 个 bot 的名字和头像会全部退化成 raw appId（MEASURED：
 * `compact` 的顶层 key 只有 `['chats']`，`bots` 是 undefined）。
 *
 * 摘掉的只有 `memberBots`：完整矩阵里 1420 群 × 56 bot 的成员关系占
 * 12341KB / 12.59MB（MEASURED），而名称/头像一个字节都不需要它。
 */
export interface GroupsNamesSnapshot {
  chats: GroupPresentation[];
  bots: unknown[];
}

interface CachedMatrix {
  matrix: GroupsMatrix;
  presentationByChatId: ReadonlyMap<string, GroupPresentation>;
  validUntil: number;
}

export interface GroupsMatrixSnapshotOptions {
  ttlMs?: number;
  retryMs?: number;
  now?: () => number;
  onRefreshError?: (error: unknown) => void;
}

export interface GroupsMatrixSnapshot {
  get: (options?: { force?: boolean }) => Promise<GroupsMatrix>;
  warm: () => void;
  invalidate: () => void;
  peekPresentation: () => ReadonlyMap<string, GroupPresentation>;
}

/**
 * 群矩阵按 chatId 汇总各 daemon 的回包，群级字段取第一个回包。会话群标记和摘要只有
 * 注册了这个会话群的 bot 才给得出；群里还有别的 bot 时，先回包的若是那个 bot，
 * 会话群就会被当成普通群。后到的回包带着会话群字段时补到已汇总的群上。
 */
export function adoptSessionGroupFields(target: Record<string, unknown>, incoming: Record<string, unknown>): void {
  if (incoming.sessionGroup !== true || target.sessionGroup === true) return;
  target.sessionGroup = true;
  if (incoming.sessionGroupMeta !== undefined) target.sessionGroupMeta = incoming.sessionGroupMeta;
}

/** 会让聚合后的群矩阵过期的 daemon SSE 事件（目前只有回复模式策略变化）。 */
export function dashboardEventInvalidatesGroupsMatrix(event: { type: string }): boolean {
  return event.type === "groups.reply-policy.changed";
}

function optionalTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Decide whether a role write (PUT/DELETE `/api/roles/:chatId`, or
 * `POST /api/role-profiles/:id/apply`) actually mutated the `hasRole` matrix
 * and should therefore invalidate the groups snapshot.
 *
 * `hasRole` (per bot × chat) feeds the roles-page「已配置/未配置」badge and the
 * groups card, so a stale snapshot leaves the badge wrong for up to the 30s TTL
 * — and the refresh button can't fix it (it hits `/api/groups` without
 * `refresh=1`). We invalidate on every successful write EXCEPT when the daemon
 * reports `changed: false`, which means the role FILE was not touched:
 *   - `apply` preview mode, and no-op / refused applies;
 *   - an injectMode-only PUT (writes just the `.meta.json` sidecar — `hasRole`
 *     is unchanged, so the common inject-mode toggle must not bust the cache);
 *   - a DELETE that removed nothing (`existed:false`).
 * Invalidating in those cases would punch through the 30s snapshot and undo the
 * fan-out savings this cache exists to provide. Responses that omit `changed`
 * entirely (e.g. a proxied text body we can't parse) still invalidate — a
 * successful write we can't introspect should refresh rather than stay stale.
 */
export function roleWriteShouldInvalidate(upstreamOk: boolean, body: unknown): boolean {
  if (!upstreamOk) return false;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    if (rec.ok === false) return false;
    // changed:false = daemon confirmed the role file was untouched (preview /
    // injectMode-only / delete-not-found). Absent field (undefined !== false)
    // → still invalidate, keeping the fail-safe "refresh when unsure" default.
    if (rec.changed === false) return false;
  }
  return true;
}


export function compactGroupsMatrix(matrix: GroupsMatrix): CompactGroupsSnapshot {
  return {
    chats: matrix.chats.flatMap((chat) => {
      const chatId = optionalTrimmedString(chat.chatId);
      if (!chatId) return [];
      return [
        {
          chatId,
          ...(optionalTrimmedString(chat.name) ? { name: optionalTrimmedString(chat.name) } : {}),
          ...(optionalTrimmedString(chat.avatar)
            ? { avatar: optionalTrimmedString(chat.avatar) }
            : {}),
        },
      ];
    }),
  };
}

function presentationMap(matrix: GroupsMatrix): ReadonlyMap<string, GroupPresentation> {
  return new Map(compactGroupsMatrix(matrix).chats.map((chat) => [chat.chatId, chat]));
}

/**
 * 名称/头像投影：chats 走 {@link compactGroupsMatrix} 的同一条白名单
 * （chatId/name/avatar），bots **整行原样保留**。
 *
 * bots 行本身很轻（MEASURED：56 行合计 11KB，字段只有 larkAppId / botName /
 * botAvatarUrl / cliId），没有裁剪价值；而裁剪它反而会引入「今天够用、明天
 * 加个字段就静默缺失」的风险——bot 身份字段是名称/头像链路的全部输入，这里
 * 宁可整行透传。真正的 12.34MB 大头在 chats[].memberBots，被上面那条白名单
 * 天然挡掉。
 */
export function groupsNamesMatrix(matrix: GroupsMatrix): GroupsNamesSnapshot {
  return {
    chats: compactGroupsMatrix(matrix).chats,
    bots: matrix.bots,
  };
}

export function enrichSessionsWithGroupNames<T extends Record<string, unknown>>(
  sessions: readonly T[],
  presentationByChatId: ReadonlyMap<string, GroupPresentation>,
): T[] {
  if (presentationByChatId.size === 0) return [...sessions];
  return sessions.map((session) => {
    if (session.chatType !== "group" || optionalTrimmedString(session.chatDisplayName))
      return session;
    const chatId = optionalTrimmedString(session.chatId);
    const name = chatId ? presentationByChatId.get(chatId)?.name : undefined;
    return name ? { ...session, chatDisplayName: name } : session;
  });
}

export function createGroupsMatrixSnapshot(
  build: () => Promise<GroupsMatrix>,
  options: GroupsMatrixSnapshotOptions = {},
): GroupsMatrixSnapshot {
  const ttlMs = options.ttlMs ?? 30_000;
  const retryMs = options.retryMs ?? 5_000;
  const now = options.now ?? Date.now;
  let cached: CachedMatrix | null = null;
  let inFlight: { generation: number; promise: Promise<GroupsMatrix> } | null = null;
  let trailingRefresh: Promise<GroupsMatrix> | null = null;
  let retryAfter = 0;
  let generation = 0;
  // Set by an explicit write-driven invalidate(). Unlike TTL soft expiry, a
  // mutation is a read-your-writes barrier: the next read must await a
  // current-generation build instead of serving the pre-write matrix.
  let hardInvalidated = false;

  const startRefresh = (): Promise<GroupsMatrix> => {
    const startedGeneration = generation;
    // Wrap the loader so a synchronous throw becomes a rejected promise and
    // flows through the fallback `.catch` (last-good snapshot) instead of
    // escaping the read call.
    let loaded: Promise<GroupsMatrix>;
    try {
      loaded = Promise.resolve(build());
    } catch (error) {
      loaded = Promise.reject(error);
    }
    const promise: Promise<GroupsMatrix> = loaded
      .then((matrix) => {
        cached = {
          matrix,
          presentationByChatId: presentationMap(matrix),
          validUntil: startedGeneration === generation ? now() + ttlMs : 0,
        };
        if (startedGeneration === generation) {
          retryAfter = 0;
          hardInvalidated = false;
        }
        return matrix;
      })
      .catch((error: unknown) => {
        options.onRefreshError?.(error);
        if (!cached) throw error;
        // Failure never renews the cached value's freshness. Throttle only the
        // next ordinary refresh attempt; invalidation and force remain immediate.
        if (startedGeneration === generation) retryAfter = now() + retryMs;
        return cached.matrix;
      })
      .finally(() => {
        if (inFlight?.promise === promise) inFlight = null;
      });
    inFlight = { generation: startedGeneration, promise };
    return promise;
  };

  const ensureCurrentGenerationRefresh = (): Promise<GroupsMatrix> => {
    if (inFlight?.generation === generation) return inFlight.promise;
    if (trailingRefresh) return trailingRefresh;
    if (inFlight) {
      // Do not fan out a second daemon-wide build concurrently. All readers that
      // arrive after invalidation share one trailing build at the latest generation.
      const startTrailing = () => {
        trailingRefresh = null;
        return ensureCurrentGenerationRefresh();
      };
      const trailing = inFlight.promise.then(startTrailing, startTrailing);
      trailingRefresh = trailing;
      return trailing;
    }
    return startRefresh();
  };

  const get = async (getOptions: { force?: boolean } = {}): Promise<GroupsMatrix> => {
    if (!getOptions.force && cached && cached.validUntil > now()) return cached.matrix;

    // A write-driven invalidation is a read-your-writes barrier: await the
    // current-generation build. TTL soft expiry below still serves stale.
    if (!getOptions.force && hardInvalidated) return ensureCurrentGenerationRefresh();

    if (!cached || getOptions.force) return ensureCurrentGenerationRefresh();
    if (now() < retryAfter) return cached.matrix;

    // Stale-while-revalidate: warm readers never wait for daemon fan-out. Cold
    // readers still share the authoritative build, and force readers await it.
    // Defer even the loader's synchronous section so it cannot block or throw
    // through an otherwise immediately serviceable warm read.
    const refresh = Promise.resolve().then(() => ensureCurrentGenerationRefresh());
    void refresh.catch(() => {
      // The last-success fallback normally absorbs this; keep background refreshes
      // best-effort even if the error reporter itself throws.
    });
    return cached.matrix;
  };

  return {
    get,
    warm() {
      void get().catch(() => {
        // Cold-cache enrichment is best-effort; the authoritative session list remains available.
      });
    },
    invalidate() {
      generation += 1;
      retryAfter = 0;
      hardInvalidated = true;
      if (cached) cached.validUntil = 0;
    },
    peekPresentation() {
      return cached?.presentationByChatId ?? new Map();
    },
  };
}

/**
 * 「@执行bot /<cmd> @目标…」形态元命令的共享 mention 解析。
 *
 * `/grant`、`/invite` 这类命令的同一种 mention 语义：
 *  - 命令词**之前**的 @ 是「点名让哪个 bot 执行」——不是目标（多 bot 群里
 *    owner 常同时 @ 多个操作 bot，位置过滤走错会把操作 bot 当目标，实测踩过：
 *    两 bot 互相 grant）；
 *  - 命令词**之后**的 @ 才是目标；排除执行 bot 自身；
 *  - text 形态（content.text 里是 key 占位符）与 post 富文本形态（inline at
 *    节点、message.mentions 常为空）都要支持；位置信息缺失的合成消息退回
 *    「全部非本 bot mention」的历史宽松行为。
 *
 * 从 grant-command.ts 提炼泛化（2026-07 /invite 落地时）；grant 的对外导出
 * （parseGrantTargets / isGrantTargetOnly / stripAllMentions）保持原样委托到这里。
 */
import { mentionIdentity, mentionAppId } from './message-parser.js';

/** 命令正则必须带 `\b` 边界、不带 g 标志（exec/index 语义依赖）。 */
export type CommandPattern = RegExp;

/**
 * `openId`：mention 的 open_id（可能为空——飞书用 `{id_type:'app_id', id:'cli_xxx'}`
 * 形态标识**群外 bot**，此时无 open_id，见 message-parser 的 mentionOpenId 注释）。
 * `appId`：mention 的 app_id（仅 app_id 形态 mention 才有）。
 * 二者至少有一个非空该 target 才被收录（/invite 拉群外 bot 主场景恰恰只有 appId）。
 * /grant 只消费 openId（授权对象必须是 open_id 主体），app_id-only 目标由
 * parseGrantTargets 过滤掉——grant 行为与历史 byte-parity（app_id 形态过去被
 * mentionOpenId 直接 drop，本就不在 grant 目标里）。
 */
export interface MentionTarget { openId: string; name: string; appId?: string; unresolved?: true }

/**
 * 从 mention 列表取「cmdPattern 匹配的命令词之后」出现的所有非本 bot @，按
 * open_id 去重、保持 @ 顺序（支持一次命令带多目标）。
 */
export function parseTargetsAfterCommand(
  message: any, botOpenId: string | undefined, cmdPattern: CommandPattern,
): MentionTarget[] {
  let content: any;
  try { content = JSON.parse(message?.content ?? '{}'); } catch { content = undefined; }

  // text 形态：@ 落在 content.text 里，每个 mention 带 key 占位符可定位其位置 → 按命令词位置过滤。
  if (content && typeof content.text === 'string') {
    return parseTextTargetsAfterCommand(content.text, message?.mentions ?? [], botOpenId, cmdPattern);
  }
  // post（富文本）形态：@ 落在 inline `at` 节点（message.mentions 常为空、偶有填充，统一走节点序）→
  // 按命令词节点位置过滤，不被「message.mentions 是否填充」左右。
  const inner = content?.zh_cn ?? content?.en_us ?? content;
  if (Array.isArray(inner?.content)) {
    return parsePostAtMentions(message, botOpenId, cmdPattern);
  }

  // 合成消息（仅 mentions、无 content 结构，多见于单测/旧调用）：无位置信息，退回全部非本 bot。
  const seen = new Set<string>();
  const out: MentionTarget[] = [];
  for (const x of (message?.mentions ?? [])) {
    const { openId: oid, appId } = resolveMentionIdentity(x);
    const dedup = oid || appId;                 // app_id 形态无 open_id，用 appId 去重
    if (!dedup || oid === botOpenId || appId === botOpenId || seen.has(dedup)) continue;
    seen.add(dedup);
    out.push({ openId: oid ?? '', name: x.name ?? oid ?? appId ?? '', ...(appId ? { appId } : {}) });
  }
  return out;
}

/** text 形态：只取「命令词之后」的非本 bot mention。用 mention 的 key 占位符定位其在 text 里的
 *  位置；`key(?!\d)` 边界规避 @_user_1 / @_user_10 前缀歧义（与 isCommandTargetOnly 同款）。
 *  定位不到 key（异常形态）时保守退回「视为目标」，与历史行为一致，不漏真实 target。 */
function parseTextTargetsAfterCommand(
  text: string, mentions: any[], botOpenId: string | undefined, cmdPattern: CommandPattern,
): MentionTarget[] {
  const cmdIdx = text.search(cmdPattern);
  const seen = new Set<string>();
  const out: MentionTarget[] = [];
  for (const m of mentions) {
    const { openId: oid, appId } = resolveMentionIdentity(m);
    const dedup = oid || appId;                 // app_id 形态（群外 bot）无 open_id，用 appId 去重
    if (!dedup || oid === botOpenId || appId === botOpenId || seen.has(dedup)) continue;
    const key = m?.key;
    if (cmdIdx >= 0 && typeof key === 'string' && key.length > 0) {
      const km = new RegExp(`${escapeRe(key)}(?!\\d)`).exec(text);
      if (km && km.index <= cmdIdx) continue;   // 命令词之前 = 操作 bot 点名，剔除
    }
    seen.add(dedup);
    out.push({ openId: oid ?? '', name: m.name ?? oid ?? appId ?? '', ...(appId ? { appId } : {}) });
  }
  return out;
}

/**
 * 归一化一条 mention 的权威身份，覆盖飞书各链路的多种形态：
 *  - WS 原始：id 为对象 `{open_id, app_id}` 或字符串 + id_type；
 *  - parseEventMessage 归一化 / substitute-app-mentions：顶层 `openId` / `appId` / `app_id`。
 * 识别范围与共享 @ 门 messageMentionsBot / mentionAppId 对齐，避免有效身份被误判 unresolved。
 * openId 与 appId 可能同时存在（同一 bot 既有本 app 视角的 open_id，又有 cli_ app_id），
 * 必须同时保留：/grant 只用 openId，/invite 优先用 appId 直接拉人、绝不按名字兜底。
 */
function resolveMentionIdentity(m: any): { openId?: string; appId?: string } {
  const id = mentionIdentity(m);
  const openId = id.openId || (typeof m?.openId === 'string' ? m.openId : undefined);
  const appId = id.appId || mentionAppId(m);
  return { openId: openId || undefined, appId: appId || undefined };
}

/** post `at` 节点 user_id → 真实身份（openId/appId 可同时有）。
 *  非占位真实 id：cli_ 归 appId、其余归 openId（历史行为）；占位 key 经 mentions 按 key 精确映射。
 *  找不到对应 mention 条目返回 undefined；有条目但无身份时返回两个空字段（调用方判 unresolved）。 */
function resolvePostAtIdentity(
  userId: string, mentions: any[] | undefined,
): { openId?: string; appId?: string } | undefined {
  if (!userId.startsWith('@_')) {
    return /^cli_/.test(userId) ? { appId: userId } : { openId: userId };
  }
  const m = (mentions ?? []).find(x => x?.key === userId);
  if (!m) return undefined;
  return resolveMentionIdentity(m);
}

/** post 命令在拼接文本中覆盖到的首/末 text 节点 seq（节点序跨段落连续）。 */
interface PostCommandSpan { startSeq: number; endSeq: number }

/**
 * 在 post 文档的【拼接 text 文本】里定位命令词，并把字符偏移映射回节点 seq。
 * 与路由层 extractMessageTextForRouting 的拼接一致：跨段落、只取 tag==='text' 节点、
 * 直接 join('')。富文本局部加粗/样式会把一个命令拆到相邻 text 节点（如 '/gr' + 'ant '），
 * 逐节点 cmdPattern.test 会漏判，导致位置语义三处不一致；统一用本定位。
 * 返回命令首字符所在节点与末字符所在节点；拼接文本无命令时返回 null。
 */
function locatePostCommand(inner: any, cmdPattern: CommandPattern): PostCommandSpan | null {
  if (!Array.isArray(inner?.content)) return null;
  let joined = '';
  const spans: Array<{ seq: number; start: number; end: number }> = [];
  let seq = 0;
  for (const para of inner.content) {
    if (!Array.isArray(para)) continue;
    for (const node of para) {
      if (node?.tag === 'text' && typeof node.text === 'string') {
        const start = joined.length;
        joined += node.text;
        spans.push({ seq, start, end: joined.length });
      }
      seq++;
    }
  }
  const m = cmdPattern.exec(joined);
  if (!m || m.index < 0 || m[0].length === 0) return null;
  const charNode = (off: number): number | undefined => {
    for (const sp of spans) {
      if (off >= sp.start && off < sp.end) return sp.seq;
    }
    return undefined;
  };
  // 末字符偏移取 m.index + len - 1（end 是排他上界）。
  const startSeq = charNode(m.index);
  const endSeq = charNode(m.index + m[0].length - 1);
  if (startSeq === undefined || endSeq === undefined) return null;
  return { startSeq, endSeq };
}

/** 从 post inline `at` 节点取非本 bot 的目标（user_name 兜 name），按 user_id 去重、保持顺序。
 *  同 text 形态：只收「命令词文本之后」的 `at` 节点（前导 @ 是操作 bot 点名，剔除）。 */
function parsePostAtMentions(message: any, botOpenId: string | undefined, cmdPattern: CommandPattern): MentionTarget[] {
  const seen = new Set<string>();
  const out: MentionTarget[] = [];
  let content: any;
  try { content = JSON.parse(message?.content ?? '{}'); } catch { return out; }
  const inner = content?.zh_cn ?? content?.en_us ?? content;
  if (!Array.isArray(inner?.content)) return out;
  // 命令可能被样式拆到相邻 text 节点：在拼接文本上定位，得到命令覆盖的末节点 seq。
  const cmdSpan = locatePostCommand(inner, cmdPattern);
  let seq = 0;
  const ats: Array<{ openId: string; appId: string; raw: string; name: string; seq: number }> = [];
  for (const para of inner.content) {
    if (!Array.isArray(para)) continue;
    for (const node of para) {
      if (node?.tag === 'at' && node.user_id) {
        // post 的 at.user_id 常是 mention 占位 key（@_user_N），真实身份在 message.mentions 里；
        // 查不到对应 mention 或条目无身份时不给身份（openId/appId 皆空），绝不把占位 key 当身份写入授权。
        // 完整保留 openId + appId（同一目标可二者并存）：/grant 取 openId，/invite 优先按 appId 直邀。
        const ident = resolvePostAtIdentity(node.user_id, message?.mentions);
        const openId = ident?.openId ?? '';
        const appId = ident?.appId ?? '';
        ats.push({
          openId, appId, raw: node.user_id,
          name: node.user_name ?? (openId || appId || node.user_id), seq,
        });
      }
      seq++;
    }
  }
  for (const a of ats) {
    const dedup = a.openId || a.appId || a.raw;
    if ((a.openId && a.openId === botOpenId) || seen.has(dedup)) continue;
    // at 落在命令覆盖到的末节点之前（含命令被拆成多节点、夹在命令片段间的 at）= 命令前点名，剔除。
    if (cmdSpan && a.seq <= cmdSpan.endSeq) continue;
    seen.add(dedup);
    if (!a.openId && !a.appId) { out.push({ openId: '', name: a.name, unresolved: true }); continue; }
    out.push({ openId: a.openId, name: a.name, ...(a.appId ? { appId: a.appId } : {}) });
  }
  return out;
}

/**
 * 本 bot 是否「只是作为命令的目标」被 @（@ 出现在命令词之后），而不是被前导 @
 * 点名执行命令的操作 bot。命中（仅目标）返回 true，调用方应静默放手——否则
 * 目标 bot 会误回 owner_only / 把自己剔空后误执行。
 *
 * 本 bot 的身份判据要**同时**认 open_id 与 app_id：飞书对「群外 / 协作 bot」的 @
 * 常以 `{id_type:'app_id', id:'cli_xxx'}` 形态下发（无 open_id），只认 open_id 会
 * 漏判 `@OperatorBot /cmd @ThisBot(app_id 形态)` → guard 不命中 → 目标 bot 误回
 * owner_only / 已在群（实测 blocker，2026-07 /invite app_id 支持）。botAppId 即本
 * bot 的 larkAppId（app_id 形态自我识别用）。
 *
 * text 与 post（富文本）两种消息形态都覆盖（同 parseTargetsAfterCommand）：
 *  - text：{"text":"@_user_1 /cmd @_user_2"}，@ 是占位符 key；用「key 后不接数字」
 *    的边界锁定整 token，规避 @_user_1 / @_user_10 这类 key 前缀歧义。
 *  - post：@ 是独立的 `at` 节点（不在 text 里、mentions 可能为空），按文档节点
 *    顺序比较本 bot 的 `at` 节点与含命令词的 text 节点的先后。
 */
/**
 * 斜杠命令是否排在这条消息里**所有** @ 之前。
 *
 * 免@ 斜杠命令用它区分 @ 的两种角色（两者的 mentionsAnotherMember 都为 true，
 * 光看那个布尔值分不出来）：
 *  - `@张三 /solve 看看` —— 先点名再下命令，是把活儿交给张三 → 让路；
 *  - `/solve @张三 看看` —— 命令在前，@ 是命令自己的参数 → 仍然发给本 bot。
 *
 * 两种消息形态的位置信息藏在不同地方，必须分开判（与 isCommandTargetOnly 同款）：
 *  - text：mention 以 `@_user_N` 占位符内联在正文里，字符位置即先后，正文
 *    trimStart 后以 `/` 开头就说明命令在最前。
 *  - post：@ 是独立的 `at` 节点，**根本不在 text 里** —— 拼接出来的正文天然以命令
 *    开头，只看字符串会把「前导 @」误判成「命令在最前」，让路语义在富文本下失效。
 *    所以按文档节点顺序比较首个 `at` 与首个以 `/` 开头的 text 节点。
 *
 * 形态无法识别（合成消息 / 非法 JSON）时返回 false，即退回「有 @ 就让路」的保守
 * 历史行为。
 */
export function commandPrecedesMentions(message: any): boolean {
  let content: any;
  try { content = JSON.parse(message?.content ?? '{}'); } catch { return false; }

  if (typeof content?.text === 'string') return /^\s*\//.test(content.text);

  const inner = content?.zh_cn ?? content?.en_us ?? content;
  if (Array.isArray(inner?.content)) {
    let seq = 0, cmdSeq = -1, atSeq = -1;
    for (const para of inner.content) {
      if (!Array.isArray(para)) continue;
      for (const node of para) {
        // 段落只是排版，节点序在整篇文档内连续累加 —— 换行不该改变先后判定。
        if (cmdSeq < 0 && node?.tag === 'text' && /^\s*\//.test(node.text ?? '')) cmdSeq = seq;
        if (atSeq < 0 && node?.tag === 'at') atSeq = seq;
        seq++;
      }
    }
    return cmdSeq >= 0 && (atSeq < 0 || cmdSeq < atSeq);
  }
  return false;
}

export function isCommandTargetOnly(
  message: any, botOpenId: string | undefined, cmdPattern: CommandPattern, botAppId?: string,
): boolean {
  if (!botOpenId && !botAppId) return false;
  /** 该 mention 是否指向本 bot（open_id 或 app_id 任一命中；含归一化顶层形态）。 */
  const isMe = (m: any): boolean => {
    const { openId, appId } = resolveMentionIdentity(m);
    return (!!botOpenId && openId === botOpenId) || (!!botAppId && appId === botAppId);
  };
  let content: any;
  try { content = JSON.parse(message?.content ?? '{}'); } catch { return false; }

  if (typeof content?.text === 'string') {
    const key = (message?.mentions ?? []).find(isMe)?.key;
    if (!key) return false;
    const cmdIdx = content.text.search(cmdPattern);
    const keyMatch = new RegExp(`${escapeRe(key)}(?!\\d)`).exec(content.text);
    const myIdx = keyMatch ? keyMatch.index : -1;
    return cmdIdx >= 0 && myIdx > cmdIdx;
  }

  const inner = content?.zh_cn ?? content?.en_us ?? content;
  if (Array.isArray(inner?.content)) {
    // 命令可能被样式拆到相邻 text 节点：在拼接文本上定位，取命令覆盖的末节点 seq。
    const cmdSpan = locatePostCommand(inner, cmdPattern);
    let seq = 0, mySeq = -1;
    for (const para of inner.content) {
      if (!Array.isArray(para)) continue;
      for (const node of para) {
        // post at 节点：user_id 可能是本 bot 的 open_id（群内）或 app_id（cli_ 前缀，群外形态），
        // 也可能是占位 key（@_user_N）经 mentions 映射；同一 mention 可同时带两种身份，分别比较。
        if (mySeq < 0 && node?.tag === 'at' && node.user_id) {
          const ident = resolvePostAtIdentity(node.user_id, message?.mentions);
          if (ident && ((!!ident.openId && ident.openId === botOpenId)
              || (!!ident.appId && ident.appId === botAppId))) {
            mySeq = seq;
          }
        }
        seq++;
      }
    }
    return !!cmdSpan && mySeq > cmdSpan.endSeq;
  }
  return false;
}

/**
 * 命令词【之后】是否出现指向本 bot 的 @（open_id 或 app_id 任一命中）。
 * 与 isCommandTargetOnly 不同：不要求「首个 self 在命令后」——`@本Bot /grant @本Bot`
 * 前导 @ 是操作 bot、尾部 @ 是 self 目标时，parseTargetsAfterCommand 会把尾部 self
 * 过滤掉，导致目标被掏空、误落裸 /grant 整群分支。本谓词单独保留「命令后有 self」事实，
 * 供 grant/revoke 空目标分支 fail closed。命令词之前的 self（操作点名）不计。
 */
export function hasSelfTargetAfterCommand(
  message: any, botOpenId: string | undefined, cmdPattern: CommandPattern, botAppId?: string,
): boolean {
  if (!botOpenId && !botAppId) return false;
  const isSelfIdentity = (openId?: string, appId?: string): boolean =>
    (!!botOpenId && openId === botOpenId) || (!!botAppId && appId === botAppId);
  let content: any;
  try { content = JSON.parse(message?.content ?? '{}'); } catch { return false; }

  if (typeof content?.text === 'string') {
    const cmdIdx = content.text.search(cmdPattern);
    if (cmdIdx < 0) return false;
    for (const m of (message?.mentions ?? [])) {
      const { openId, appId } = resolveMentionIdentity(m);
      if (!isSelfIdentity(openId, appId)) continue;
      const key = m?.key;
      if (typeof key !== 'string' || !key) continue;   // 无 key 无法在正文定位，保守不计
      const km = new RegExp(`${escapeRe(key)}(?!\\d)`).exec(content.text);
      if (km && km.index > cmdIdx) return true;
    }
    return false;
  }

  const inner = content?.zh_cn ?? content?.en_us ?? content;
  if (Array.isArray(inner?.content)) {
    // 命令可能被样式拆到相邻 text 节点：用拼接定位得到命令覆盖的末节点 seq。
    const cmdSpan = locatePostCommand(inner, cmdPattern);
    if (!cmdSpan) return false;
    let seq = 0;
    for (const para of inner.content) {
      if (!Array.isArray(para)) continue;
      for (const node of para) {
        if (node?.tag === 'at' && node.user_id && seq > cmdSpan.endSeq) {
          const ident = resolvePostAtIdentity(node.user_id, message?.mentions);
          if (ident && isSelfIdentity(ident.openId, ident.appId)) return true;
        }
        seq++;
      }
    }
  }
  return false;
}

/** 把文本里所有 `@<name>` mention token 去掉（split/join，防正则注入），归一空白后 trim。 */
export function stripAllMentions(text: string, mentions: any[]): string {
  let s = text;
  for (const m of mentions ?? []) {
    const name = m?.name;
    if (typeof name === 'string' && name.length) s = s.split(`@${name}`).join(' ');
  }
  return s.replace(/\s+/g, ' ').trim();
}

export function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

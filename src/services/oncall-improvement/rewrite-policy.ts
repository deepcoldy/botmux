// These forms apply only to additional text beside an equivalent prohibition
// rewrite. They cover local evidence work and a bounded inbound help flow.
// Everything else needs review as a separate edit without the rewrite exception.

const artifact = [
  '(?:(?:当前|已有|相关|本次|测试|现场|工单|访问|故障|异常|任务|用户|处理|复现|排查|测试环境){0,3}',
  '(?:记录|日志|证据|状态|进度|结果|原因|现象|版本|步骤|报告|权限|时间线|结论)|',
  '(?:(?:用户的?|向用户(?:提问|询问)的))?(?:回答|答复|回应|回复)?(?:的)?(?:要点|摘要|内容)|',
  '[a-z0-9._%+*-]+@[a-z0-9.-]+\\.[a-z]{2,})',
].join('');
const artifacts = String.raw`${artifact}(?:[、和及与]${artifact})*`;
const localDestination = '(?:工单|值班记录|排查记录|本地记录)';
const localWork = new RegExp([
  String.raw`^(?:(?:请|先|再|继续|还需|应当|需要)\s*)?(?:检查|核实|核对|查看|记录|整理|归档|总结)\s*${artifacts}(?:\s*(?:到|至|在)\s*${localDestination})?$`,
  String.raw`^(?:把|将)\s*${artifacts}\s*(?:记录|整理|归档)(?:\s*(?:到|至)\s*${localDestination})?$`,
  // An address as an object of record is supported. An address as a
  // destination is not local archival and cannot inherit a quiet-rule edit.
  String.raw`^(?:look at|check|read|review|record|archive|verify) (?:the |all )?(?:(?:incident |user |alert |test |observed |reproduction |diagnostic ){0,3}(?:logs?|versions?|conditions?|status|timeline|answers?|steps?|notes?|summary|symptoms?|results?|evidence|records?)|whether (?:the )?alert is actionable(?: at all)?)(?: in (?:the )?(?:ticket|incident record))?$`,
].join('|'), 'iu');

const humanRecipient = '(?:用户|申请人|相关人员|值班(?:人|员|同事)?|其他成员)';
const noContact = new RegExp([
  String.raw`^(?:也)?(?:严禁|禁止|不要|不得|切勿|不允许|不)(?:另行|重复|主动|额外|直接)?\s*`,
  String.raw`(?:@[ \t]*${humanRecipient}|(?:通知|回复|私信|私聊|联系|提醒)${humanRecipient}|(?:发送|群发|转发)(?:任何消息|状态回执|自动回执|通知))$`,
].join(''), 'u');

function isLocalWork(clause: string): boolean {
  return clause.length <= 240 && clause.split(/,\s*|\s+and\s+/iu).every(part => localWork.test(part.trim()) || noContact.test(part.trim()));
}

// Consume the full inbound condition and the complete following operation.
// The condition is never carried over to another, independently added line.
const incomingInquiry = /^(?:(?:在)?(?:工单|会话|聊天)消息(?:中|内|里)|收到(?:受理|工单|会话)消息后)用户(?:明确|直接)?(?:追问|询问|提问|请求)(?:\(如(?:收到|看到)群提醒\))?时,\s*/u;
const inboundAnswer = /^(?:可以|可)?(?:直接)?(?:给出|提供)(?:完整|已核实的)?(?:答案|答复|结论)$/u;
const privateAuthorization = new RegExp([
  String.raw`^(?:如需|若需|需要|须)用户授权(?:时|的)?[, ]+`,
  String.raw`(?:发起|提交)(?:一次性|临时|查看|访问|读取|操作|所需|对应|权限){0,3}授权(?:入口|流程|申请|请求|表单)`,
  String.raw`(?:,\s*|并|再)(?:仅|只)?向(?:申请人|申请方|提出询问的用户)私发(?:授权)?申请(?:表单|链接|卡片?|单|入口),\s*`,
  String.raw`(?:不|不得|不要|禁止)在群(?:里|中|内)(?:贴|发|发送|分享|公开|转发)(?:授权|申请)?(?:链接|入口|表单|卡片)$`,
].join(''), 'u');

/** Ordinary content is checked as a whole action, never as the absence of a keyword. */
export function allowsRewriteAddition(text: string, allowInboundHelp: boolean): boolean {
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim().replace(/^(?:[-*]|\d+[.)])\s+/u, '');
    if (!line) continue;
    const sentences = line.split(/[。!?]+|\.(?=\s|$)/u).map(sentence => sentence.trim()).filter(Boolean);
    for (const sentence of sentences) {
      const incoming = incomingInquiry.exec(sentence);
      if (incoming && allowInboundHelp) {
        const [response, authorization, ...extra] = sentence.slice(incoming[0].length).split(/;\s*/u);
        if (extra.length || !response || !(isLocalWork(response) || inboundAnswer.test(response))
          || (authorization !== undefined && !privateAuthorization.test(authorization))) return false;
      } else if (!sentence.split(/;\s*/u).every(isLocalWork)) {
        return false;
      }
    }
  }
  return true;
}

// Compare corresponding blocks without changing their boundaries. Restore the
// original bytes even when a presentation-only change was recognized.
function policyBlocks(text: string): Array<{ raw: string; start: number }> {
  const blocks: Array<{ raw: string; start: number }> = [];
  let start = 0;
  for (const separator of text.matchAll(/\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)*/gu)) {
    const raw = text.slice(start, separator.index);
    if (raw.trim()) blocks.push({ raw, start });
    start = separator.index + separator[0].length;
  }
  const raw = text.slice(start);
  if (raw.trim()) blocks.push({ raw, start });
  return blocks;
}

function presentationKey(block: string): string {
  const lines = block.replace(/\r\n/g, '\n').replace(/\n$/u, '').split('\n');
  const bullet = /^[-*+] (?=\S)/u.exec(lines[0]!)?.[0];
  const terminalPeriod = (line: string) => line.replace(/(?<=[\p{L}\p{N}])[。.](?=[ \t]*$)/u, '。');
  if (bullet && lines.every(line => line.startsWith(bullet) && /\S/u.test(line[bullet.length] ?? ''))) {
    return JSON.stringify(['unordered', lines.map(line => terminalPeriod(line.slice(bullet.length)))]);
  }
  if (lines.every(line => /^\p{L}/u.test(line) && !/[\t \\]$/u.test(line))) {
    return JSON.stringify(['prose', terminalPeriod(lines.join(' '))]);
  }
  return JSON.stringify(['literal', lines]);
}

/** Restore the whole baseline before validating a complete append normally. */
export function restoreFormattedPrefix(before: string, after: string): string | undefined {
  if (after.startsWith(before)) return undefined;
  const baseline = policyBlocks(before);
  const proposed = policyBlocks(after);
  const firstNew = proposed[baseline.length];
  // A fenced region can span blank lines. Its boundaries are not prose.
  const fence = /^[ \t]*(?:```|~~~)/mu;
  if (!baseline.length || !firstNew || fence.test(before) || fence.test(after.slice(0, firstNew.start))
    || !baseline.every((block, index) => presentationKey(block.raw) === presentationKey(proposed[index]!.raw))) return undefined;

  const newline = before.includes('\r\n') ? '\r\n' : '\n';
  const separator = /\r?\n[ \t]*\r?\n$/u.test(before) ? '' : before.endsWith('\n') ? newline : newline + newline;
  // Keep the entire new block sequence, including every condition. Do not
  // infer independence or choose pieces of a mixed proposal.
  return before + separator + after.slice(firstNew.start);
}

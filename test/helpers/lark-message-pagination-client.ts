export const state = {
  /** 合成会话，oldest -> newest */
  messages: [] as any[],
  /** message.get 是否能解析出 thread_id（快路径 / 回落路径） */
  threadIdResolvable: true,
  /** 第 N 次（1 起）list 调用返回非零业务码 */
  failAtListCall: 0,
  /** 第 N 次 list 调用返回的 data 不带 items（但仍给 page_token） */
  itemsMissingAtListCall: 0,
  listCalls: [] as Array<Record<string, unknown>>,
  reactionPages: [] as any[],
  reactionCalls: [] as Array<Record<string, unknown>>,
};

export const ROOT = 'om_root';

export class MockClient {
  async request({ url, params }: { url: string; params?: any }) {
    if (/\/open-apis\/im\/v1\/messages\/[^/]+$/.test(url)) {
      return {
        code: 0,
        data: { items: [{ message_id: ROOT, thread_id: state.threadIdResolvable ? 'omt_x' : undefined }] },
      };
    }
    if (/\/open-apis\/im\/v1\/messages\/[^/]+\/reactions$/.test(url)) {
      state.reactionCalls.push({ ...params });
      const page = state.reactionPages[state.reactionCalls.length - 1];
      if (!page) throw new Error('unexpected reaction page in mock');
      return page;
    }
    if (url === '/open-apis/im/v1/messages') {
      state.listCalls.push({ ...params });
      const n = state.listCalls.length;
      if (state.failAtListCall === n) return { code: 230002, msg: 'bot not in chat' };
      const pageSize = Number(params?.page_size ?? 50);
      const ordered = params?.sort_type === 'ByCreateTimeDesc' ? [...state.messages].reverse() : [...state.messages];
      const offset = params?.page_token ? Number(params.page_token) : 0;
      const next = offset + pageSize;
      const page_token = next < ordered.length ? String(next) : undefined;
      if (state.itemsMissingAtListCall === n) return { code: 0, data: { page_token } };
      return { code: 0, data: { items: ordered.slice(offset, offset + pageSize), page_token } };
    }
    throw new Error(`unexpected url in mock: ${url}`);
  }
}

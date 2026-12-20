export const state = {
  /** Whether message.get resolves a thread_id (fast path) or not (fallback). */
  threadIdResolvable: true,
  /** Every message in the synthetic thread, oldest -> newest. */
  thread: [] as any[],
  /** Requested sort_type per messages.list call, for the pagination assertions. */
  listCalls: [] as Array<{ container: string; sort: string; pageSize: number }>,
};

export const ROOT = 'om_root';

export class MockClient {
  async request({ url, params }: { url: string; params?: any }) {
    // message.get — used by resolveThreadId
    if (/\/open-apis\/im\/v1\/messages\/[^/]+$/.test(url)) {
      return {
        code: 0,
        data: { items: [{ message_id: ROOT, thread_id: state.threadIdResolvable ? 'omt_x' : undefined }] },
      };
    }
    // messages.list — thread container or chat container
    if (url === '/open-apis/im/v1/messages') {
      const sort = params?.sort_type ?? 'ByCreateTimeAsc';
      const pageSize = Number(params?.page_size ?? 50);
      state.listCalls.push({ container: params?.container_id_type, sort, pageSize });
      const ordered = sort === 'ByCreateTimeDesc'
        ? [...state.thread].reverse()
        : [...state.thread];
      const offset = params?.page_token ? Number(params.page_token) : 0;
      const items = ordered.slice(offset, offset + pageSize);
      const next = offset + pageSize;
      return {
        code: 0,
        data: {
          items,
          page_token: next < ordered.length ? String(next) : undefined,
        },
      };
    }
    throw new Error(`unexpected url in mock: ${url}`);
  }
}

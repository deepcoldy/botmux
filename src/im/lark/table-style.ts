import type Token from 'markdown-it/lib/token.mjs';

/**
 * 飞书卡片 JSON 2.0 `table` 组件共享的行高 / 表头样式。
 *
 * 组件默认 `row_height: 'low'` 把每一行钉死成单行高度，单元格文字一旦换行就被
 * 省略号截断（Agent 输出的 Markdown 管道表格内容稍长即中招）。这里统一改用
 * `auto`：行高随内容自适应增长，再用 `row_max_height` 封顶，避免单个超长
 * 单元格把整张卡片撑得过高。
 *
 * 兼容性：`auto` 与 `row_max_height` 需飞书客户端 V7.33+，低版本会忽略这两个
 * 字段、回退到平台默认行高；`header_style.lines` 无版本门槛，表头允许换两行在
 * 所有客户端版本均生效。
 *
 * 参考：https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/card-json-v2-components/content-components/table
 */

/** 自适应行高下的单格最大高度；飞书允许 32px–999px，约可容纳十余行正文。 */
export const TABLE_ROW_MAX_HEIGHT = '300px';

/**
 * 自适应行高片段（不含表头样式，供需要自定义 `header_style` 的表格复用）：
 * `{ tag: 'table', ...TABLE_AUTO_ROW_HEIGHT, header_style: <自定义>, … }`
 */
export const TABLE_AUTO_ROW_HEIGHT = Object.freeze({
  row_height: 'auto' as const,
  row_max_height: TABLE_ROW_MAX_HEIGHT,
});

/**
 * 统一灰底表头。
 *
 * `lines` 取 2 而非常见的「表头列名单行」约定，是**有意偏离**：管道表格的
 * 表头直接来自模型输出，列名可能是完整短句，钉成 1 行长表头同样会被省略号
 * 截断；两行足以容纳绝大多数列名。后人若想改回 1，请确认所有 table 构建点
 * 的表头都是受控短列名。
 */
export const TABLE_HEADER_STYLE = Object.freeze({
  text_align: 'left' as const,
  text_size: 'normal' as const,
  background_style: 'grey' as const,
  text_color: 'default' as const,
  bold: true,
  lines: 2,
});

/**
 * 表格根组件样式，展开到 table 元素上：
 * `{ tag: 'table', page_size, ...TABLE_AUTO_ROW_STYLE, columns, rows }`
 */
export const TABLE_AUTO_ROW_STYLE = Object.freeze({
  ...TABLE_AUTO_ROW_HEIGHT,
  header_style: TABLE_HEADER_STYLE,
});

/** Build a Feishu native `table` element from a `table_open … table_close` token slice. */
export function buildTableFromTokens(tokens: Token[]) {
  const headerCells: string[] = [];
  const bodyRows: string[][] = [];
  let inHead = false;
  let inBody = false;
  let currentRow: string[] | null = null;
  let inCell = false;

  for (const t of tokens) {
    switch (t.type) {
      case 'thead_open': inHead = true; break;
      case 'thead_close': inHead = false; break;
      case 'tbody_open': inBody = true; break;
      case 'tbody_close': inBody = false; break;
      case 'tr_open': currentRow = []; break;
      case 'tr_close':
        if (inBody && currentRow) bodyRows.push(currentRow);
        currentRow = null;
        break;
      case 'th_open':
      case 'td_open': inCell = true; break;
      case 'th_close':
      case 'td_close': inCell = false; break;
      case 'inline':
        if (inCell) {
          if (inHead) headerCells.push(t.content);
          else if (currentRow) currentRow.push(t.content);
        }
        break;
    }
  }

  if (headerCells.length === 0) return null;

  const columns = headerCells.map((h, i) => ({
    name: `c${i}`,
    display_name: h || ' ',
    data_type: 'lark_md',
    width: 'auto',
  }));
  const rows = bodyRows.map(r => {
    const o: Record<string, string> = {};
    for (let i = 0; i < headerCells.length; i++) o[`c${i}`] = r[i] ?? '';
    return o;
  });
  return {
    tag: 'table' as const,
    page_size: Math.min(10, Math.max(1, rows.length || 1)),
    ...TABLE_AUTO_ROW_STYLE,
    columns,
    rows,
  };
}

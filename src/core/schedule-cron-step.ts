/** These Chinese rules align to wall-clock boundaries, unlike `every Nh`. */
export function parseChineseCronStep(input: string): { expr: string; display: string; rest: string } | null {
  let m = input.match(/^每(\d+)小时\s*(.*)/s);
  if (m) {
    const h = parseInt(m[1]);
    const expr = h === 1 ? '0 * * * *' : `0 */${h} * * *`;
    return { expr, display: `每 ${h} 小时`, rest: m[2] };
  }

  m = input.match(/^每小时\s*(.*)/s);
  if (m) return { expr: '0 * * * *', display: '每小时', rest: m[1] };

  m = input.match(/^每(\d+)分钟\s*(.*)/s);
  if (m) {
    const min = parseInt(m[1]);
    return { expr: `*/${min} * * * *`, display: `每 ${min} 分钟`, rest: m[2] };
  }

  return null;
}

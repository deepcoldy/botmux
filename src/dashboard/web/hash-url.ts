/**
 * 从完整 URL（如 `HashChangeEvent.oldURL`）取出 hash 片段；没有 hash 时返回 null。
 *
 * 放在零依赖的叶子模块里：`leave-guard.ts` 是所有 Dashboard 页面共用的底层守卫，
 * 不能静态 import `dashboard-routes.ts`——路由表通过动态 import 引用全部页面，
 * 那条边会让反向依赖图把每个用 leave-guard 的测试都算成依赖全部页面，
 * 扇出越过定向分类阈值（>120），导致改动 bot-defaults-page 时退化为全量测试。
 */
export function hashFromFullUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const index = url.indexOf('#');
  return index >= 0 ? url.slice(index) : null;
}

import type { EntryRow } from '@/data/types'
import { listRows } from '@/data/local-store'
import { resolveAreaForRoute } from './area-recovery'

export const MODULE = 'route'
export const ENTITY = '巡检路线'
export const NAME = '巡检路线'
export const OPERATION_TERM = "确认路线"
export const FIELDS = ["路线名称", "起始点位", "终点点位", "预计耗时", "区域编号", "恢复状态", "登记编号", "负责人", "生效版本", "附注"]
export const REQUIRED_FIELDS = ["路线名称", "起始点位", "终点点位"]
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
export const ACTION_RULES: Record<string, string> = {"确认路线": "已确认", "提交确认": "待确认", "撤回记录": "已撤回"}

export function validate(values: Record<string, string>): string[] {
  return REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
}

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

export function domainSnapshot(rows: EntryRow[]) {
  return {
    module: MODULE,
    entity: ENTITY,
    artifact: `${ENTITY}状态记录`,
    count: rows.length,
    abnormal: rows.filter((row) => row.abnormal).length,
    byStatus: Object.fromEntries(
      STATUS_ORDER.map((status) => [status, rows.filter((row) => row.status === status).length]),
    ),
  }
}

// ── 跨模块：路线详情按区域编号回到同一份区域台账 ──
// 区域列表与路线详情页都来自同一份区域登记，不允许路线侧残留旧的区域副本。
export async function getRouteArea(routeId: number): Promise<{ route: EntryRow | null; area: EntryRow | null }> {
  const routes = await listRows('route')
  const route = routes.find(r => Number(r.id) === routeId) ?? null
  if (!route) return { route: null, area: null }
  const areas = await listRows('area')
  return { route, area: resolveAreaForRoute(route, areas) }
}

// ── 跨模块：路线签到点 ──
export async function getRouteCheckpoints(routeId: number): Promise<{ route: EntryRow | null; checkpoints: EntryRow[] }> {
  const routes = await listRows('route')
  const checkins = await listRows('checkin')
  const route = routes.find(r => Number(r.id) === routeId)
  if (!route) return { route: null, checkpoints: [] }
  const routeName = String(route['路线名称'] ?? '')
  return { route, checkpoints: checkins.filter(c => String(c['签到位点'] ?? '').includes(routeName.slice(0, 2))) }
}

// ── 跨模块：路线关联设备 ──
export async function getRouteEquipment(routeId: number): Promise<EntryRow[]> {
  const routes = await listRows('route')
  const route = routes.find(r => Number(r.id) === routeId)
  if (!route) return []
  const startPoint = String(route['起始点位'] ?? '')
  const equipments = await listRows('equipment')
  return equipments.filter(e => String(e['所属区域'] ?? '').includes(startPoint.slice(0, 2)))
}

// ── 路线进度详情 ──
export async function getRouteProgressDetail(routeId: number): Promise<{ total: number; completed: number; percent: number }> {
  const { checkpoints } = await getRouteCheckpoints(routeId)
  const total = Math.max(checkpoints.length, 1)
  const completed = checkpoints.filter(c => c.status === '已确认').length
  return { total, completed, percent: Math.round((completed / total) * 100) }
}

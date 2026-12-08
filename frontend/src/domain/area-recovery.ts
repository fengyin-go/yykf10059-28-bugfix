import type { EntryRow } from '@/data/types'

// ── 区域台账恢复 / 路线清单回写的纯逻辑层 ──
// 不碰 localStorage / IndexedDB，输入快照、输出合并结果，保证恢复流程可单测。

export const AREA_MODULE = 'area'
export const ROUTE_MODULE = 'route'
export const AREA_CODE_FIELD = '区域编号'
export const AREA_FACTORY_FIELD = '所属厂区'
export const ROUTE_AREA_CODE_FIELD = '区域编号'
export const ROUTE_RECOVERY_FIELD = '恢复状态'

export const SOURCE_IDB = 'indexeddb'
export const SOURCE_LOCAL = 'local-storage'
export const SOURCE_SEED = 'seed'

/** 已撤回的登记不再是有效登记，恢复时只保留但不参与有效匹配 */
const WITHDRAWN_STATUS = '已撤回'

type Snapshot = Record<string, EntryRow[]>

function updatedAt(row: EntryRow): number {
  return typeof row._updatedAt === 'number' ? row._updatedAt : 0
}

function isWithdrawn(row: EntryRow): boolean {
  return String(row.status) === WITHDRAWN_STATUS
}

/** 有效登记：未撤回且没有被冲突挂起（待核行仍在台账里，但不算可接续的有效区域号） */
export function isEffectiveArea(row: EntryRow): boolean {
  return !isWithdrawn(row) && !row._conflict
}

/** 区域业务键：区域编号（同号不同厂区不能无声并成一条，故厂区不进键，冲突另判） */
export function areaKey(row: EntryRow): string {
  return String(row[AREA_CODE_FIELD] ?? '').trim()
}

/** 去掉台账内部记账字段后，用于判断两条登记内容是否一致 */
function businessContent(row: EntryRow): string {
  const { id, _updatedAt, _source, _idempotencyKey, _conflict, _conflictWith, ...rest } = row
  return JSON.stringify(rest)
}

function latestFirst(a: EntryRow, b: EntryRow): number {
  const diff = updatedAt(b) - updatedAt(a)
  if (diff !== 0) return diff
  // 时间相同：主库（IndexedDB）优先于本地副本，再按 id 保证确定性
  if (a._source !== b._source) {
    if (a._source === SOURCE_IDB) return -1
    if (b._source === SOURCE_IDB) return 1
  }
  return Number(b.id) - Number(a.id)
}

/**
 * 合并同一条业务键下的多份登记。
 * - 内容一致（重复提交 / 双端各存一份）：只保留最新落盘的一条，旧行计入去重。
 * - 内容不一致（同号不同厂区、迟到修订互撞）：全部保留并挂「待核冲突」，交班长处理，
 *   不能无声替换成同一条。
 */
function reconcileKeyGroup(rows: EntryRow[]): { kept: EntryRow[]; deduped: number; conflicts: number } {
  const ordered = [...rows].sort(latestFirst)
  const winners: EntryRow[] = []
  let deduped = 0
  let conflicts = 0

  for (const row of ordered) {
    const identical = winners.find((w) => businessContent(w) === businessContent(row))
    if (identical) {
      // 同一份登记的重复副本：以最新落盘行为准，旧副本不进台账
      deduped += 1
      continue
    }
    winners.push(row)
  }

  if (winners.length > 1) {
    // 同号但内容不同：保留全部，逐行挂待核冲突，绝不无声覆盖
    const ids = winners.map((w) => Number(w.id))
    for (const row of winners) {
      const other = winners.find((w) => w !== row)
      row._conflict = `区域编号 ${areaKey(row)} 存在 ${winners.length} 份不一致登记（同号不同厂区或迟到写入），待班长核对`
      row._conflictWith = other ? Number(other.id) : ids.find((v) => v !== Number(row.id))
      conflicts += 1
    }
  }

  return { kept: winners, deduped, conflicts }
}

/**
 * 区域台账恢复：把主库（IndexedDB）与本地副本（localStorage）里的区域登记合并成同一份台账。
 * 区域列表与路线详情页都从这份台账取数。
 */
export function reconcileAreas(idbRows: EntryRow[], localRows: EntryRow[]): {
  rows: EntryRow[]
  deduped: number
  conflicts: number
} {
  const groups = new Map<string, EntryRow[]>()
  const noKey: EntryRow[] = []

  for (const row of idbRows) {
    const key = areaKey(row)
    if (!key) {
      noKey.push(row)
      continue
    }
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  for (const row of localRows) {
    const key = areaKey(row)
    if (!key) {
      noKey.push(row)
      continue
    }
    groups.set(key, [...(groups.get(key) ?? []), row])
  }

  const merged: EntryRow[] = []
  let deduped = 0
  let conflicts = 0
  // 按区域编号稳定排序，保证同一份输入永远得到同一顺序的台账
  for (const [key, group] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const result = reconcileKeyGroup(group)
    merged.push(...result.kept)
    deduped += result.deduped
    conflicts += result.conflicts
  }
  // 没有区域编号的行（异常数据）原样保留，不参与按号接续
  merged.push(...noKey)
  // 重新分配连续 id，避免主库 / 本地副本 id 碰撞；原 id 留痕便于追溯
  merged.forEach((row, index) => {
    row.id = index + 1
  })

  return { rows: merged, deduped, conflicts }
}

/** 有效区域台账索引：区域编号 -> 有效登记（待核 / 已撤回不在其中） */
export function effectiveAreaIndex(rows: EntryRow[]): Map<string, EntryRow> {
  const index = new Map<string, EntryRow>()
  for (const row of rows) {
    if (!isEffectiveArea(row)) continue
    const key = areaKey(row)
    if (key && !index.has(key)) index.set(key, row)
  }
  return index
}

/** 待核冲突行（班长处理入口） */
export function listAreaConflicts(rows: EntryRow[]): EntryRow[] {
  return rows.filter((row) => Boolean(row._conflict))
}

/**
 * 把区域恢复结果回写路线清单：
 * 路线沿用已有的区域编号，工作台凭编号还能接续原来的巡次。
 * 待核冲突的区域号在路线上标记「待核」，匹配不到有效区域标记「未匹配」。
 */
export function writeBackRoutes(routeRows: EntryRow[], areaRows: EntryRow[]): {
  routes: EntryRow[]
  linked: number
  unmatched: number
} {
  const effective = effectiveAreaIndex(areaRows)
  const conflictCodes = new Set(
    listAreaConflicts(areaRows).map((row) => areaKey(row)).filter(Boolean),
  )
  let linked = 0
  let unmatched = 0

  const routes = routeRows.map((row) => {
    const next: EntryRow = { ...row }
    const code = String(next[ROUTE_AREA_CODE_FIELD] ?? '').trim()
    if (!code) {
      next[ROUTE_RECOVERY_FIELD] = next[ROUTE_RECOVERY_FIELD] ?? ''
      return next
    }
    if (effective.has(code)) {
      next[ROUTE_RECOVERY_FIELD] = '已恢复'
      linked += 1
    } else if (conflictCodes.has(code)) {
      next[ROUTE_RECOVERY_FIELD] = '待核'
    } else {
      next[ROUTE_RECOVERY_FIELD] = '未匹配'
      unmatched += 1
    }
    return next
  })

  return { routes, linked, unmatched }
}

/** 路线详情页按区域编号解析到同一份区域台账里的登记 */
export function resolveAreaForRoute(route: EntryRow, areaRows: EntryRow[]): EntryRow | null {
  const code = String(route[ROUTE_AREA_CODE_FIELD] ?? '').trim()
  if (!code) return null
  return areaRows.find((row) => areaKey(row) === code) ?? null
}

/**
 * 通用快照合并：主库 + 本地副本按模块做并集，按 id 合并同一行的不同版本（新落盘胜），
 * 避免旧缓存整包覆盖已落盘的新保存。区域模块随后走专用的同号核对。
 */
export function mergeSnapshots(idbSnapshot: Snapshot, localSnapshot: Snapshot): Snapshot {
  const keys = new Set([...Object.keys(idbSnapshot), ...Object.keys(localSnapshot)])
  const merged: Snapshot = {}
  for (const key of keys) {
    const byId = new Map<number, EntryRow>()
    const order: number[] = []
    const take = (rows: EntryRow[] | undefined) => {
      for (const row of rows ?? []) {
        const id = Number(row.id)
        const existing = byId.get(id)
        if (!existing) {
          byId.set(id, { ...row })
          order.push(id)
        } else {
          // 同一行的两个版本：落盘时间新的胜，时间相同主库胜
          const winner = latestFirst(existing, row) < 0 ? existing : row
          byId.set(id, { ...winner })
        }
      }
    }
    take(idbSnapshot[key])
    take(localSnapshot[key])
    merged[key] = order.map((id) => byId.get(id)!)
  }
  return merged
}

/** 幂等的区域登记写入：重复提交只保留一个有效区域号，返回是否实际新增 */
export function upsertArea(rows: EntryRow[], incoming: EntryRow): {
  rows: EntryRow[]
  created: boolean
  conflict: boolean
} {
  const key = areaKey(incoming)
  const existingIndex = rows.findIndex((row) => areaKey(row) === key)
  if (existingIndex < 0) {
    return { rows: [...rows, incoming], created: true, conflict: false }
  }

  const existing = rows[existingIndex]
  if (incoming._idempotencyKey && existing._idempotencyKey === incoming._idempotencyKey) {
    return { rows, created: false, conflict: false }
  }
  if (businessContent(existing) === businessContent(incoming)) {
    // 同号同内容的重复提交，保留先落盘的一条
    return { rows, created: false, conflict: false }
  }

  // 同号不同内容：不覆盖，双方挂待核冲突
  const nextId = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
  const conflictRow: EntryRow = { ...incoming, id: nextId }
  const message = `区域编号 ${key} 存在不一致登记（同号不同厂区或迟到写入），待班长核对`
  conflictRow._conflict = message
  conflictRow._conflictWith = Number(existing.id)
  const updatedExisting: EntryRow = {
    ...existing,
    _conflict: message,
    _conflictWith: nextId,
  }
  const next = [...rows]
  next[existingIndex] = updatedExisting
  next.push(conflictRow)
  return { rows: next, created: true, conflict: true }
}

/** 工作台的记录、分页结果与操作回执。 */

export type EntryRow = {
  id: number
  status: string
  pending: boolean
  abnormal: boolean
  /** 最近一次本地落盘时间（毫秒），恢复时用于新旧判定，缺省按 0 处理 */
  _updatedAt?: number
  /** 数据来源：indexeddb（主库）/ local-storage（本地副本）/ seed（示例） */
  _source?: string
  /** 幂等键，离线重复提交时据此只保留一个有效登记 */
  _idempotencyKey?: string
  /** 待核冲突标记：同号不同厂区或迟到写入互撞时留给班长处理 */
  _conflict?: string
  /** 冲突对手行 id，便于台账中定位互撞的两条登记 */
  _conflictWith?: number
  [field: string]: string | number | boolean | undefined
}

export type ModuleMeta = {
  key: string
  name: string
  entity: string
  desc: string
  fields: string[]
  statuses: string[]
  actions: string[]
  actionTargets: Record<string, string>
  hold?: { action: string; source: string; match_field: string; source_status: string; message: string } | null
  metrics: string[]
}

export type PageResult = {
  items: EntryRow[]
  total: number
  page: number
  size: number
}

export type ActionResult = {
  ok: boolean
  message: string
}

export type OverviewResult = {
  cards: { label: string; value: number }[]
  modules: { name: string; created: number; pending: number; abnormal: number }[]
}

/** 离线队列条目 */
export type OfflineQueueItem = {
  id: string
  action: 'create' | 'update' | 'action'
  moduleKey: string
  payload: Record<string, unknown>
  createdAt: number
  retryCount: number
  lastError?: string
  /** 业务幂等键：同一提交重试 / 重复入队只生效一次 */
  idempotencyKey?: string
}

/** 区域台账恢复结果（回写路线清单与工作台共用） */
export type AreaRecoveryReport = {
  /** 恢复出的有效区域登记数（去重、去撤回后） */
  recovered: number
  /** 去重合并掉的重复登记数 */
  deduped: number
  /** 待班长核对的冲突条数（同号不同厂区 / 迟到写入互撞） */
  conflicts: number
  /** 回写路线清单的条数 */
  routesLinked: number
  /** 没能匹配到有效区域的路线条数 */
  routesUnmatched: number
  /** 恢复后仍可检索到的区域编号 */
  areaCodes: string[]
}

/** 跨模块关联 */
export type CrossModuleLink = {
  id: string
  sourceModule: string
  sourceId: number
  targetModule: string
  targetId: number
  linkType: string
  createdAt: number
}

/** 巡检进度摘要 */
export type PatrolProgress = {
  routeKey: string
  routeName: string
  totalCheckpoints: number
  completedCheckpoints: number
  totalReadings: number
  abnormalReadings: number
  defectsFound: number
  photosTaken: number
  completionPercent: number
}

/** 网络状态 */
export type NetworkStatus = 'online' | 'offline' | 'reconnecting'
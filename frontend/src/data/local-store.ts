import { SEED_ROWS } from './seed'
import type { AreaRecoveryReport, EntryRow, OfflineQueueItem, CrossModuleLink } from './types'
import {
  AREA_MODULE,
  ROUTE_MODULE,
  SOURCE_IDB,
  SOURCE_LOCAL,
  SOURCE_SEED,
  mergeSnapshots,
  reconcileAreas,
  writeBackRoutes,
} from '@/domain/area-recovery'

// ── IndexedDB 离线持久化层（主库），localStorage 为本地副本/回退 ──
const DB_NAME = 'patrol-notes-db'
const DB_VERSION = 2
const ENTRIES_STORE = 'entries'
const QUEUE_STORE = 'offline-queue'
const LINKS_STORE = 'cross-links'
const SYNC_STORE = 'sync-meta'
const RECOVERY_META_KEY = 'area-recovery-report'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** IndexedDB entries 仓库存的是 { key, value }，兼容历史上直接存快照的情况 */
function unwrapSnapshot(stored: unknown): Record<string, EntryRow[]> | undefined {
  if (!stored || typeof stored !== 'object') return undefined
  if ('value' in stored) {
    const value = (stored as { value: unknown }).value
    return value && typeof value === 'object' ? (value as Record<string, EntryRow[]>) : undefined
  }
  return stored as Record<string, EntryRow[]>
}

// ── IndexedDB 连接 ──
let dbPromise: Promise<IDBDatabase> | null = null

function idbAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.indexedDB)
}

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  if (!idbAvailable()) {
    return Promise.reject(new Error('IndexedDB 不可用'))
  }
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result
      if (!db.objectStoreNames.contains(ENTRIES_STORE)) {
        db.createObjectStore(ENTRIES_STORE, { keyPath: 'key' })
      }
      if (!db.objectStoreNames.contains(QUEUE_STORE)) {
        const queueStore = db.createObjectStore(QUEUE_STORE, { keyPath: 'id' })
        queueStore.createIndex('createdAt', 'createdAt')
      }
      if (!db.objectStoreNames.contains(LINKS_STORE)) {
        const linksStore = db.createObjectStore(LINKS_STORE, { keyPath: 'id' })
        linksStore.createIndex('sourceModule', 'sourceModule')
        linksStore.createIndex('targetModule', 'targetModule')
      }
      if (!db.objectStoreNames.contains(SYNC_STORE)) {
        db.createObjectStore(SYNC_STORE, { keyPath: 'key' })
      }
    }
    request.onsuccess = (event) => {
      resolve((event.target as IDBOpenDBRequest).result)
    }
    request.onerror = () => void reject(request.error || new Error('IndexedDB 打开失败'))
    request.onblocked = () => {
      console.warn('IndexedDB 被阻塞，关闭旧连接后重试')
      setTimeout(() => { dbPromise = null; void openDB() }, 1000)
    }
  })
  return dbPromise
}

async function idbGet(storeName: string, key: string): Promise<unknown> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const store = tx.objectStore(storeName)
    const request = store.get(key)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function idbPut(storeName: string, value: unknown): Promise<void> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    const store = tx.objectStore(storeName)
    const request = store.put(value)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
}

async function idbDelete(storeName: string, key: string): Promise<void> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    const store = tx.objectStore(storeName)
    const request = store.delete(key)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
}

async function idbGetAll(storeName: string): Promise<unknown[]> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const store = tx.objectStore(storeName)
    const request = store.getAll()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

// ── localStorage 本地副本 ──
const STORAGE_KEY = 'patrol-notes:entries'

function storageAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.localStorage)
}

/** 直接读取 localStorage 里的原始快照，不掺示例数据、不走内存缓存 */
function readRawStorage(): Record<string, EntryRow[]> | null {
  if (!storageAvailable()) return null
  const raw = window.localStorage.getItem(STORAGE_KEY)
  if (!raw) return null
  try {
    return JSON.parse(raw) as Record<string, EntryRow[]>
  } catch {
    return null
  }
}

/** 仅在本地没有任何已保存数据时播种示例数据；已有数据绝不被示例覆盖 */
function readStorage(): Record<string, EntryRow[]> {
  const fallback = clone(SEED_ROWS)
  const parsed = readRawStorage()
  if (!parsed) {
    if (storageAvailable()) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fallback))
    return fallback
  }
  return { ...fallback, ...parsed }
}

// ── 内存缓存 ──
let cache: Record<string, EntryRow[]> | null = null
let lastRecoveryReport: AreaRecoveryReport | null = null

function stampSource(snapshot: Record<string, EntryRow[]>, source: string): Record<string, EntryRow[]> {
  const next: Record<string, EntryRow[]> = {}
  for (const [key, rows] of Object.entries(snapshot)) {
    next[key] = rows.map((row) => ({ ...row, _source: row._source ?? source }))
  }
  return next
}

/**
 * 区域台账恢复：从主库（IndexedDB）与本地副本（localStorage）实际已受理的保存记录中
 * 合并出同一份区域登记，再把有效登记的恢复结果回写路线清单。
 * 同号不同厂区不无声替换；重复提交去重；互撞记录挂待核冲突留给班长。
 */
function recoverAreaLedger(
  idbSnapshot: Record<string, EntryRow[]>,
  localSnapshot: Record<string, EntryRow[]>,
  merged: Record<string, EntryRow[]>,
): AreaRecoveryReport {
  const idbAreas = (idbSnapshot[AREA_MODULE] ?? []).map((row) => ({
    ...row,
    _source: row._source ?? SOURCE_IDB,
  }))
  const localAreas = (localSnapshot[AREA_MODULE] ?? []).map((row) => ({
    ...row,
    _source: row._source ?? SOURCE_LOCAL,
  }))

  const areaResult = reconcileAreas(idbAreas, localAreas)
  merged[AREA_MODULE] = areaResult.rows

  const routeResult = writeBackRoutes(merged[ROUTE_MODULE] ?? [], areaResult.rows)
  merged[ROUTE_MODULE] = routeResult.routes

  const effectiveCodes = areaResult.rows
    .filter((row) => !row._conflict && String(row.status) !== '已撤回')
    .map((row) => String(row['区域编号'] ?? '').trim())
    .filter(Boolean)

  const report: AreaRecoveryReport = {
    recovered: effectiveCodes.length,
    deduped: areaResult.deduped,
    conflicts: areaResult.conflicts,
    routesLinked: routeResult.linked,
    routesUnmatched: routeResult.unmatched,
    areaCodes: [...new Set(effectiveCodes)].sort(),
  }
  lastRecoveryReport = report
  return report
}

async function persistCache(): Promise<void> {
  if (!cache) return
  // 主库与本地副本写同一份恢复后的快照，杜绝旧缓存整包覆盖新落盘
  try {
    await idbPut(ENTRIES_STORE, { key: 'entries', value: cache })
  } catch {
    // IndexedDB 不可用时落到本地副本
  }
  if (storageAvailable()) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cache))
    } catch {
      // 配额等问题：主库已写成功时不影响数据安全
    }
  }
}

async function ensureCache(): Promise<Record<string, EntryRow[]>> {
  if (cache) return cache

  const seedSnapshot = stampSource(clone(SEED_ROWS), SOURCE_SEED)
  let idbSnapshot: Record<string, EntryRow[]> = {}
  let localSnapshot: Record<string, EntryRow[]> = {}

  try {
    const stored = await idbGet(ENTRIES_STORE, 'entries')
    const value = unwrapSnapshot(stored)
    if (value && Object.keys(value).length > 0) idbSnapshot = value
  } catch {
    idbSnapshot = {}
  }

  const rawLocal = readRawStorage()
  if (rawLocal && Object.keys(rawLocal).length > 0) localSnapshot = rawLocal

  if (Object.keys(idbSnapshot).length === 0 && Object.keys(localSnapshot).length === 0) {
    // 首次打开：示例数据播种到两层存储
    cache = clone(seedSnapshot)
    await persistCache()
    return cache
  }

  // 主库 + 本地副本并集合并（按行取新落盘版本），示例数据只补齐缺失模块
  const merged = mergeSnapshots(
    stampSource(idbSnapshot, SOURCE_IDB),
    stampSource(localSnapshot, SOURCE_LOCAL),
  )
  for (const [key, rows] of Object.entries(seedSnapshot)) {
    if (!merged[key] || merged[key].length === 0) merged[key] = clone(rows)
  }

  // 恢复区域台账并把结果回写路线清单
  const report = recoverAreaLedger(idbSnapshot, localSnapshot, merged)
  try {
    await idbPut(SYNC_STORE, { key: RECOVERY_META_KEY, report, recoveredAt: Date.now() })
  } catch {
    // 元数据落盘失败不影响台账本身
  }

  cache = merged
  await persistCache()
  return cache
}

export function getRecoveryReport(): AreaRecoveryReport | null {
  return lastRecoveryReport ? clone(lastRecoveryReport) : null
}

/** 应用启动入口：确保重开时区域台账恢复流程跑过一遍 */
export async function recoverOnStartup(): Promise<AreaRecoveryReport | null> {
  await ensureCache()
  return getRecoveryReport()
}

export async function allRows(): Promise<Record<string, EntryRow[]>> {
  return ensureCache()
}

export function allRowsSync(): Record<string, EntryRow[]> {
  if (cache) return cache
  // 同步路径（导出 / 概览）拿不到 IndexedDB 时，读本地副本并补示例，不触发整包覆盖
  return readStorage()
}

export async function listRows(key: string): Promise<EntryRow[]> {
  const all = await ensureCache()
  return all[key] ?? []
}

/**
 * 落盘前重新读取主库最新快照做合并，防止另一窗口 / 旧页迟到的整包写入
 * 覆盖已经落盘的那次保存。
 */
async function mergeBeforeSave(key: string, rows: EntryRow[]): Promise<EntryRow[]> {
  let latest: EntryRow[] | null = null
  try {
    const value = unwrapSnapshot(await idbGet(ENTRIES_STORE, 'entries'))
    latest = value?.[key] ?? null
  } catch {
    latest = null
  }
  if (!latest) return rows

  const incomingIds = new Set(rows.map((row) => Number(row.id)))
  // 主库里存在、当前写入里缺失的行（另一窗口的新保存）必须保留
  const preserved = latest.filter((row) => !incomingIds.has(Number(row.id)))
  if (preserved.length === 0) return rows

  const maxId = Math.max(0, ...rows.map((row) => Number(row.id) || 0))
  const stitched = preserved.map((row, index) => ({ ...row, id: maxId + index + 1 }))
  return [...rows, ...stitched]
}

export async function saveRows(key: string, rows: EntryRow[]): Promise<void> {
  const all = await ensureCache()
  const now = Date.now()
  const stamped = rows.map((row) => ({ ...row, _updatedAt: row._updatedAt ?? now }))
  const safeRows = await mergeBeforeSave(key, stamped)
  const next = { ...all, [key]: safeRows }
  cache = next
  await persistCache()
}

export async function resetRows(key: string): Promise<EntryRow[]> {
  const rows = clone(SEED_ROWS[key] ?? [])
  await saveRows(key, rows)
  return rows
}

export function storageKey(): string {
  return STORAGE_KEY
}

// ── 跨窗口：另一窗口落盘后，本窗口内存缓存作废，下次读取重新走恢复合并 ──
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key === STORAGE_KEY && event.newValue) cache = null
  })
}

/** 仅供自动化验证：重置内存连接与缓存，模拟彻底重开应用 */
export function __resetForTests(): void {
  cache = null
  dbPromise = null
  lastRecoveryReport = null
}

// ── 离线队列管理 ──
export async function enqueueOffline(item: Omit<OfflineQueueItem, 'id' | 'createdAt' | 'retryCount'>): Promise<string> {
  const id = `offline-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
  const queueItem: OfflineQueueItem = { ...item, id, createdAt: Date.now(), retryCount: 0 }
  try {
    await idbPut(QUEUE_STORE, queueItem)
  } catch {
    // localStorage fallback
  }
  return id
}

export async function getPendingQueue(): Promise<OfflineQueueItem[]> {
  try {
    const items = await idbGetAll(QUEUE_STORE) as OfflineQueueItem[]
    return items.sort((a, b) => a.createdAt - b.createdAt)
  } catch {
    return []
  }
}

export async function updateQueueItem(id: string, updates: Partial<OfflineQueueItem>): Promise<void> {
  try {
    const existing = await idbGet(QUEUE_STORE, id) as OfflineQueueItem | undefined
    if (existing) {
      await idbPut(QUEUE_STORE, { ...existing, ...updates })
    }
  } catch {
    // ignore
  }
}

export async function removeQueueItem(id: string): Promise<void> {
  try {
    await idbDelete(QUEUE_STORE, id)
  } catch {
    // ignore
  }
}

export async function clearQueue(): Promise<void> {
  // clearing not needed currently
}

// ── 跨模块关联 ──
export async function createLink(link: Omit<CrossModuleLink, 'id' | 'createdAt'>): Promise<string> {
  const id = `link-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
  const fullLink: CrossModuleLink = { ...link, id, createdAt: Date.now() }
  try {
    await idbPut(LINKS_STORE, fullLink)
  } catch {
    // ignore
  }
  return id
}

export async function getLinksBySource(sourceModule: string, sourceId: number): Promise<CrossModuleLink[]> {
  try {
    const all = await idbGetAll(LINKS_STORE) as CrossModuleLink[]
    return all.filter(l => l.sourceModule === sourceModule && l.sourceId === sourceId)
  } catch {
    return []
  }
}

export async function getLinksByTarget(targetModule: string, targetId: number): Promise<CrossModuleLink[]> {
  try {
    const all = await idbGetAll(LINKS_STORE) as CrossModuleLink[]
    return all.filter(l => l.targetModule === targetModule && l.targetId === targetId)
  } catch {
    return []
  }
}

// ── 同步元数据 ──
export async function getSyncMeta(key: string): Promise<number> {
  try {
    const meta = await idbGet(SYNC_STORE, key) as { key: string; lastSynced: number } | undefined
    return meta?.lastSynced ?? 0
  } catch {
    return 0
  }
}

export async function setSyncMeta(key: string, lastSynced: number): Promise<void> {
  try {
    await idbPut(SYNC_STORE, { key, lastSynced })
  } catch {
    // ignore
  }
}

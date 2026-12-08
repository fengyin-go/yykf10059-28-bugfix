import { ref } from 'vue'
import type { NetworkStatus } from '@/data/types'

// ── 网络状态监听 ──
const currentStatus = ref<NetworkStatus>('online')
const lastOnlineTime = ref(Date.now())
const isOnline = ref(navigator.onLine)

let listeners: Array<(status: NetworkStatus) => void> = []

export function useNetworkStatus() {
  return {
    status: currentStatus,
    isOnline,
    lastOnlineTime,
  }
}

export function onNetworkChange(callback: (status: NetworkStatus) => void): () => void {
  listeners.push(callback)
  return () => {
    listeners = listeners.filter(fn => fn !== callback)
  }
}

function updateStatus() {
  if (navigator.onLine) {
    currentStatus.value = 'online'
    isOnline.value = true
    lastOnlineTime.value = Date.now()
  } else {
    currentStatus.value = 'offline'
    isOnline.value = false
  }
  listeners.forEach(fn => fn(currentStatus.value))
}

// 初始化监听
if (typeof window !== 'undefined') {
  window.addEventListener('online', updateStatus)
  window.addEventListener('offline', updateStatus)

  // 定期心跳检测（每30秒）
  setInterval(() => {
    if (currentStatus.value === 'offline' && navigator.onLine) {
      // 状态可能已恢复但事件未触发
      updateStatus()
    }
  }, 30000)
}

// ── 离线队列同步 ──
import {
  getPendingQueue,
  removeQueueItem,
  updateQueueItem,
} from '@/data/local-store'
import { moduleMeta, createEntrySync, runActionSync } from '@/api/local-service'

let syncInProgress = false
let syncTimer: ReturnType<typeof setTimeout> | null = null

export async function triggerSync(): Promise<{ synced: number; failed: number }> {
  if (syncInProgress) return { synced: 0, failed: 0 }
  syncInProgress = true

  try {
    const queue = await getPendingQueue()
    if (queue.length === 0) {
      syncInProgress = false
      return { synced: 0, failed: 0 }
    }

    currentStatus.value = 'reconnecting'
    let synced = 0
    let failed = 0
    const seenIdempotency = new Set<string>()

    for (const item of queue) {
      try {
        // 重复提交（中断后接着保存产生的重号队列项）只放行一次
        if (item.idempotencyKey) {
          if (seenIdempotency.has(item.idempotencyKey)) {
            await removeQueueItem(item.id)
            synced++
            continue
          }
          seenIdempotency.add(item.idempotencyKey)
        }
        switch (item.action) {
          case 'create': {
            const payload = { ...(item.payload as Record<string, string>) }
            if (item.idempotencyKey && !payload.__idempotencyKey) {
              payload.__idempotencyKey = item.idempotencyKey
            }
            const result = await createEntrySync(
              item.moduleKey,
              payload,
            )
            if (result.ok) {
              await removeQueueItem(item.id)
              synced++
            } else {
              throw new Error(result.message)
            }
            break
          }
          case 'action': {
            const result = await runActionSync(
              item.moduleKey,
              item.payload.rowId as number,
              item.payload.action as string,
            )
            if (result.ok) {
              await removeQueueItem(item.id)
              synced++
            } else {
              throw new Error(result.message)
            }
            break
          }
          default:
            await removeQueueItem(item.id)
            synced++
        }
      } catch (err) {
        failed++
        await updateQueueItem(item.id, {
          retryCount: item.retryCount + 1,
          lastError: err instanceof Error ? err.message : '同步失败',
        })
      }
    }

    if (navigator.onLine) {
      currentStatus.value = 'online'
      isOnline.value = true
    }

    return { synced, failed }
  } finally {
    syncInProgress = false
  }
}

export function startAutoSync(intervalMs: number = 15000): () => void {
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      void triggerSync()
    })
  }
  syncTimer = setInterval(() => {
    if (navigator.onLine) {
      void triggerSync()
    }
  }, intervalMs)
  return () => {
    if (syncTimer) clearInterval(syncTimer)
  }
}
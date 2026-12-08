<template>
  <section class="page sync-page">
    <header class="page-head">
      <div>
        <h2>离线同步中心</h2>
        <p class="page-desc">管理离线操作队列与数据同步状态</p>
      </div>
    </header>

    <!-- 网络状态 -->
    <div class="network-status" :class="networkClass">
      <div class="status-dot"></div>
      <div class="status-info">
        <strong>{{ statusText }}</strong>
        <span>{{ statusDetail }}</span>
      </div>
      <button class="btn" :class="isOnline ? 'primary' : ''" @click="syncNow" :disabled="syncing">
        {{ syncing ? '同步中…' : '立即同步' }}
      </button>
    </div>

    <!-- 同步队列 -->
    <h3 style="margin-top: 24px">待同步队列</h3>
    <div class="table-scroll"><table class="data-table">
      <thead>
        <tr>
          <th>操作</th>
          <th>模块</th>
          <th>创建时间</th>
          <th>重试次数</th>
          <th>状态</th>
          <th>操作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="item in queue" :key="item.id">
          <td>{{ actionLabel(item.action) }}</td>
          <td>{{ item.moduleKey }}</td>
          <td>{{ formatTime(item.createdAt) }}</td>
          <td>{{ item.retryCount }}</td>
          <td>
            <span v-if="item.retryCount > 3 && item.lastError" class="error-text">失败</span>
            <span v-else class="success-text">等待</span>
          </td>
          <td>
            <button v-if="item.retryCount > 3" class="btn small" @click="removeQueue(item.id)">移除</button>
          </td>
        </tr>
        <tr v-if="!queue.length">
          <td colspan="6" class="empty-state">同步队列为空，所有操作已同步</td>
        </tr>
      </tbody>
    </table></div>

    <!-- 区域台账恢复结果 -->
    <h3 style="margin-top: 24px">区域台账恢复</h3>
    <div class="storage-cards">
      <div class="storage-card" v-for="info in recoveryInfo" :key="info.label">
        <span class="storage-label">{{ info.label }}</span>
        <strong class="storage-value" :class="{ 'error-text': info.warn }">{{ info.value }}</strong>
      </div>
    </div>
    <div class="table-scroll" v-if="conflicts.length" style="margin-top: 12px">
      <table class="data-table">
        <thead>
          <tr>
            <th>区域编号</th>
            <th>区域名称</th>
            <th>所属厂区</th>
            <th>来源</th>
            <th>待核原因</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in conflicts" :key="String(row.id)">
            <td>{{ row['区域编号'] }}</td>
            <td>{{ row['区域名称'] }}</td>
            <td>{{ row['所属厂区'] }}</td>
            <td>{{ sourceLabel(String(row._source)) }}</td>
            <td class="error-text">{{ row._conflict }}</td>
          </tr>
        </tbody>
      </table>
      <p class="page-desc" style="margin-top: 8px">同号不同厂区或迟到写入互撞的登记不会互相覆盖，保留在此处待班长核对处理。</p>
    </div>

    <!-- 存储信息 -->
    <h3 style="margin-top: 24px">本地存储</h3>
    <div class="storage-cards">
      <div class="storage-card" v-for="info in storageInfo" :key="info.label">
        <span class="storage-label">{{ info.label }}</span>
        <strong class="storage-value">{{ info.value }}</strong>
      </div>
    </div>

    <div class="actions-row" style="margin-top: 24px; display: flex; gap: 12px;">
      <button class="btn" @click="clearCache">清理缓存</button>
      <button class="btn" @click="reloadPage">刷新页面</button>
      <button class="btn danger" @click="resetAll">重置所有数据</button>
    </div>

    <footer class="page-foot">
      <span>上次同步: {{ lastSyncText }}</span>
      <span v-if="syncResult" :class="syncResult.failed > 0 ? 'error-text' : 'success-text'">
        同步结果: {{ syncResult.synced }} 成功, {{ syncResult.failed }} 失败
      </span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { ref, onMounted, computed } from 'vue'
import { useNetworkStatus, triggerSync } from '@/pwa/network-status'
import { getPendingQueue, removeQueueItem } from '@/data/local-store'
import { clearAllCaches } from '@/pwa/register'
import { allRowsSync } from '@/data/local-store'
import { MODULES } from '@/data/modules'
import { lastAreaRecoveryReport, listAreaConflictEntries } from '@/api/local-service'
import type { AreaRecoveryReport, EntryRow, OfflineQueueItem } from '@/data/types'

const { status, isOnline, lastOnlineTime } = useNetworkStatus()
const queue = ref<OfflineQueueItem[]>([])
const syncing = ref(false)
const syncResult = ref<{ synced: number; failed: number } | null>(null)
const lastSyncTime = ref(Date.now())
const recoveryReport = ref<AreaRecoveryReport | null>(lastAreaRecoveryReport())
const conflicts = ref<EntryRow[]>([])

const recoveryInfo = computed(() => {
  const report = recoveryReport.value
  return [
    { label: '恢复有效区域', value: report ? report.recovered : 0, warn: false },
    { label: '去重重复登记', value: report ? report.deduped : 0, warn: false },
    { label: '待核冲突', value: report ? report.conflicts : 0, warn: (report?.conflicts ?? 0) > 0 },
    { label: '回写路线', value: report ? report.routesLinked : 0, warn: false },
    { label: '未匹配路线', value: report ? report.routesUnmatched : 0, warn: (report?.routesUnmatched ?? 0) > 0 },
  ]
})

function sourceLabel(source: string): string {
  const map: Record<string, string> = {
    'indexeddb': '主库',
    'local-storage': '本地副本',
    'seed': '示例数据',
  }
  return map[source] ?? source
}

const networkClass = computed(() => ({ 'network-online': isOnline.value, 'network-offline': !isOnline.value, 'network-reconnecting': status.value === 'reconnecting' }))
const statusText = computed(() => status.value === 'online' ? '在线' : status.value === 'reconnecting' ? '同步中' : '离线')
const statusDetail = computed(() => isOnline.value ? '可以正常同步数据' : '数据将暂存在本地，恢复网络后自动同步')
const lastSyncText = computed(() => new Date(lastSyncTime.value).toLocaleString())

const storageInfo = computed(() => {
  try {
    const all = allRowsSync()
    const keys = Object.keys(all)
    const totalRows = MODULES.reduce((sum, m) => sum + (all[m.key] || []).length, 0)
    const lsSize = typeof window !== 'undefined' && window.localStorage ? new Blob([JSON.stringify(window.localStorage)]).size : 0
    return [
      { label: '模块数', value: keys.length },
      { label: '总记录数', value: totalRows },
      { label: 'localStorage 大小', value: `${(lsSize / 1024).toFixed(1)} KB` },
      { label: '队列条目', value: queue.value.length },
    ]
  } catch {
    return [{ label: '模块数', value: 0 }, { label: '总记录数', value: 0 }, { label: '存储大小', value: '0 KB' }, { label: '队列条目', value: 0 }]
  }
})

function actionLabel(action: string): string {
  const map: Record<string, string> = { create: '新建', update: '更新', action: '操作' }
  return map[action] || action
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString()
}

async function syncNow() {
  syncing.value = true
  syncResult.value = null
  try {
    syncResult.value = await triggerSync()
    lastSyncTime.value = Date.now()
    await loadQueue()
  } catch (err) {
    syncResult.value = { synced: 0, failed: 1 }
  } finally {
    syncing.value = false
  }
}

async function loadQueue() {
  try {
    queue.value = await getPendingQueue()
  } catch {
    queue.value = []
  }
}

async function removeQueue(id: string) {
  await removeQueueItem(id)
  await loadQueue()
}

function clearCache() {
  void clearAllCaches()
}

function reloadPage() {
  window.location.reload()
}

function resetAll() {
  if (confirm('确定要重置所有数据吗？此操作不可撤销。')) {
    window.localStorage.clear()
    window.location.reload()
  }
}

async function loadRecovery() {
  recoveryReport.value = lastAreaRecoveryReport()
  try {
    conflicts.value = await listAreaConflictEntries()
  } catch {
    conflicts.value = []
  }
}

onMounted(() => {
  void loadQueue()
  void loadRecovery()
})
</script>

<style scoped>
.sync-page { padding: 24px; }
.page-head { margin-bottom: 20px; }
.page-desc { color: #6b7280; font-size: 14px; }
.network-status {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 16px 20px;
  border-radius: 10px;
  border: 1px solid #e5e7eb;
}
.network-online { background: #f0fdf4; border-color: #bbf7d0; }
.network-offline { background: #fef2f2; border-color: #fecaca; }
.network-reconnecting { background: #fffbeb; border-color: #fde68a; }
.status-dot {
  width: 12px; height: 12px; border-radius: 50%; flex-shrink: 0;
}
.network-online .status-dot { background: #22c55e; }
.network-offline .status-dot { background: #ef4444; }
.network-reconnecting .status-dot { background: #f59e0b; animation: pulse 1.5s infinite; }
@keyframes pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}
.status-info { flex: 1; }
.status-info strong { display: block; font-size: 15px; }
.status-info span { font-size: 13px; color: #6b7280; }
.btn { padding: 6px 16px; border: 1px solid #d1d5db; border-radius: 6px; background: #fff; cursor: pointer; font-size: 14px; }
.btn.primary { background: #2563eb; color: #fff; border-color: #2563eb; }
.btn.small { padding: 4px 10px; font-size: 12px; }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn.danger { color: #dc2626; border-color: #fca5a5; }
.table-scroll { overflow-x: auto; margin-top: 12px; }
.data-table { width: 100%; border-collapse: collapse; font-size: 14px; }
.data-table th { background: #f3f4f6; padding: 10px 12px; text-align: left; font-weight: 600; border-bottom: 2px solid #e5e7eb; }
.data-table td { padding: 8px 12px; border-bottom: 1px solid #f3f4f6; }
.empty-state { text-align: center; color: #9ca3af; padding: 32px; }
.storage-cards { display: flex; gap: 16px; margin-top: 12px; flex-wrap: wrap; }
.storage-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px 16px; min-width: 120px; }
.storage-label { font-size: 12px; color: #6b7280; display: block; }
.storage-value { font-size: 18px; font-weight: 700; color: #1f2937; margin-top: 4px; display: block; }
.page-foot { margin-top: 24px; padding-top: 16px; border-top: 1px solid #e5e7eb; display: flex; justify-content: space-between; color: #9ca3af; font-size: 13px; }
.error-text { color: #ef4444; }
.success-text { color: #22c55e; }
</style>
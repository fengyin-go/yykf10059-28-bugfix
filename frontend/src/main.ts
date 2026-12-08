import { createApp } from 'vue'

import App from './App.vue'
import router from './router'
import './styles/global.css'
import { registerSW } from './pwa/register'
import { startAutoSync } from './pwa/network-status'
import { recoverAreaLedgerOnStartup } from './api/local-service'

const app = createApp(App)
app.use(router)

// 重开先恢复区域台账：从主库与本地副本已受理的保存记录合并区域登记，
// 有效登记回写路线清单，再挂载工作台，保证首屏读到的就是恢复后的同一份台账。
void recoverAreaLedgerOnStartup()
  .catch((error) => console.warn('区域台账恢复失败，按现有本地数据启动：', error))
  .finally(() => app.mount('#app'))

// 注册 PWA Service Worker
void registerSW()

// 启动离线自动同步（每15秒检查一次）
startAutoSync(15000)
import { installBrowserEnv } from '../shim/browser-env.js'
import { test, assert, assertEqual } from '../shim/harness.js'

const DB_NAME = 'patrol-notes-db'
const ENTRIES_STORE = 'entries'
const STORAGE_KEY = 'patrol-notes:entries'

function areaRow(id, code, factory, extra = {}) {
  return {
    id,
    status: '已确认',
    pending: false,
    abnormal: false,
    区域编号: code,
    区域名称: `区域${code}`,
    所属厂区: factory,
    巡检周期日: '7',
    登记编号: code,
    负责人: '张三',
    生效版本: 'v1.0',
    附注: '',
    ...extra,
  }
}

function routeRow(id, code, extra = {}) {
  return {
    id,
    status: '已确认',
    pending: false,
    abnormal: false,
    路线名称: `路线${id}`,
    起始点位: '东门',
    终点点位: '西门',
    预计耗时: '30',
    区域编号: code,
    恢复状态: '',
    登记编号: `ROUT-${id}`,
    负责人: '李四',
    生效版本: 'v1.0',
    附注: '',
    ...extra,
  }
}

export default async function run() {
  const store = await import('@/data/local-store')

  async function freshEnv(seeder) {
    const env = installBrowserEnv()
    env.reset()
    seeder?.(env)
    store.__resetForTests()
    return env
  }

  await test('场景：主库旧缓存 + 本地新保存，重开后新登记不丢且旧样例不残留', async () => {
    const env = await freshEnv((e) => {
      // 上一会话：主库里只有旧数据
      e.seedIDB(DB_NAME, ENTRIES_STORE, {
        key: 'entries',
        value: {
          area: [areaRow(1, 'AREA-0001', '一厂', { _updatedAt: 100, _source: 'indexeddb' })],
          route: [routeRow(1, 'TEST-X2')],
        },
      })
      // 手机当场登记只写进了本地副本（旧缺陷路径）
      e.localStorage.set(
        STORAGE_KEY,
        JSON.stringify({
          area: [areaRow(2, 'TEST-X2', '二厂', { _updatedAt: 5000, _source: 'local-storage' })],
        }),
      )
    })

    const report = await store.recoverOnStartup()
    assert(report, '应产出恢复报告')
    assert(report.areaCodes.includes('TEST-X2'), 'TEST-X2 在恢复结果里')
    assert(report.areaCodes.includes('AREA-0001'), '主库原登记同时保留')

    const areas = await store.listRows('area')
    const codes = areas.map((r) => r.区域编号)
    assert(codes.includes('TEST-X2'), '区域台账能查到 TEST-X2')
    assert(codes.includes('AREA-0001'), '区域台账能查到主库原登记')

    // 路线清单已被回写
    const routes = await store.listRows('route')
    const linked = routes.find((r) => r.区域编号 === 'TEST-X2')
    assertEqual(linked.恢复状态, '已恢复', '路线沿用已有区域编号并标记已恢复')
    assertEqual(report.routesLinked, 1)

    // 两层存储都已写成同一份恢复快照，旧缓存不再可能覆盖
    const persistedLocal = JSON.parse(env.localStorage.get(STORAGE_KEY))
    assert(
      persistedLocal.area.some((r) => r.区域编号 === 'TEST-X2'),
      '本地副本已含恢复后的 TEST-X2',
    )
  })

  await test('场景：旧机只有本地副本一份登记，重开也能接续', async () => {
    await freshEnv((e) => {
      e.localStorage.set(
        STORAGE_KEY,
        JSON.stringify({
          area: [areaRow(1, 'LOCAL-ONLY', '三厂', { _updatedAt: 900 })],
          route: [routeRow(1, 'LOCAL-ONLY')],
        }),
      )
    })

    await store.recoverOnStartup()
    const areas = await store.listRows('area')
    assert(areas.some((r) => r.区域编号 === 'LOCAL-ONLY'), '本地独有的登记必须恢复')
    const routes = await store.listRows('route')
    assertEqual(routes[0].恢复状态, '已恢复')
  })

  await test('场景：同号不同厂区重开后双方待核，路线标待核，等班长处理', async () => {
    await freshEnv((e) => {
      e.seedIDB(DB_NAME, ENTRIES_STORE, {
        key: 'entries',
        value: {
          area: [areaRow(1, 'TEST-X2', '一厂', { _updatedAt: 100 })],
          route: [routeRow(1, 'TEST-X2')],
        },
      })
      e.localStorage.set(
        STORAGE_KEY,
        JSON.stringify({
          area: [areaRow(1, 'TEST-X2', '二厂', { _updatedAt: 800 })],
        }),
      )
    })

    const report = await store.recoverOnStartup()
    assertEqual(report.conflicts, 2, '两份不一致登记均待核')
    assertEqual(report.recovered, 0, '待核号不计入有效恢复')
    const areas = await store.listRows('area')
    assert(areas.every((r) => r._conflict), '台账保留冲突痕迹')
    const routes = await store.listRows('route')
    assertEqual(routes[0].恢复状态, '待核')
  })

  await test('场景：旧页迟到写入不会覆盖另一窗口已落盘的新保存', async () => {
    await freshEnv()
    await store.recoverOnStartup()

    const service = await import('@/api/local-service')
    // 当前窗口先受理一笔登记
    const first = await service.createEntry('area', {
      区域编号: 'TEST-X2',
      区域名称: '新登记',
      所属厂区: '二厂',
    })
    assert(first.ok)
    const afterFirst = await store.listRows('area')
    const x2 = afterFirst.find((r) => r.区域编号 === 'TEST-X2')
    assert(x2, '新登记已落盘')

    // 模拟旧页基于过期缓存提交：它的写入里不带新行 id，mergeBeforeSave 必须把新行保住
    const staleRows = afterFirst.filter((r) => r.id !== x2.id)
    await store.saveRows('area', staleRows)

    const reopened = await store.listRows('area')
    assert(
      reopened.some((r) => r.区域编号 === 'TEST-X2'),
      '已落盘的 TEST-X2 不允许被迟到的旧缓存冲掉',
    )
  })

  await test('场景：离线重复提交与队列重放只产生一个有效区域号', async () => {
    await freshEnv()
    await store.recoverOnStartup()
    const service = await import('@/api/local-service')

    const values = {
      区域编号: 'TEST-X2',
      区域名称: '离线登记',
      所属厂区: '二厂',
    }
    // 手机中断后接着保存：同一笔提交重发
    const r1 = await service.createEntryOffline('area', values)
    const r2 = await service.createEntryOffline('area', values)
    assert(r1.ok && r2.ok)

    let areas = await store.listRows('area')
    assertEqual(
      areas.filter((r) => r.区域编号 === 'TEST-X2').length,
      1,
      '同内容重复提交只保留一个区域号',
    )

    // 队列重放（网络恢复 triggerSync）
    const { triggerSync } = await import('@/pwa/network-status')
    const syncResult = await triggerSync()
    assertEqual(syncResult.failed, 0, '队列重放无失败')
    areas = await store.listRows('area')
    assertEqual(
      areas.filter((r) => r.区域编号 === 'TEST-X2').length,
      1,
      '队列重放后仍然只有一个有效区域号',
    )
    const queue = await store.getPendingQueue()
    assertEqual(queue.length, 0, '队列已清空')
  })

  await test('完整生命周期：当场登记→关闭重开→样例不增生、新登记可筛选', async () => {
    const env = await freshEnv()
    await store.recoverOnStartup()
    let areas = await store.listRows('area')
    assertEqual(areas.length, 3, '首次打开只有 3 条示例')

    const service = await import('@/api/local-service')
    const created = await service.createEntry('area', {
      区域编号: 'TEST-X2',
      区域名称: '现场新登记',
      所属厂区: '二厂',
    })
    assert(created.ok)
    areas = await store.listRows('area')
    assertEqual(areas.length, 4)
    assert(areas.some((r) => r.区域编号 === 'TEST-X2'), '当场可查')

    // 关掉再开：清内存缓存、保留两层存储
    store.__resetForTests()
    await store.recoverOnStartup()
    areas = await store.listRows('area')
    assertEqual(areas.length, 4, '重开后不增生、不丢失')
    const found = await service.listEntries('area', { 区域编号: 'TEST-X2' })
    assertEqual(found.total, 1, '重开后按 TEST-X2 仍能查到原登记号')

    const localCopy = JSON.parse(env.localStorage.get(STORAGE_KEY))
    assertEqual(localCopy.area.length, 4, '本地副本与主库同一份，无旧样例残留增生')
  })

  await test('筛选 TEST-X2 能查到原登记号（listEntries 走同一份台账）', async () => {
    await freshEnv()
    await store.recoverOnStartup()
    const service = await import('@/api/local-service')
    await service.createEntry('area', {
      区域编号: 'TEST-X2',
      区域名称: '筛选验证',
      所属厂区: '二厂',
    })
    const page = await service.listEntries('area', { 区域编号: 'TEST-X2' })
    assertEqual(page.total, 1)
    assertEqual(page.items[0].区域编号, 'TEST-X2')
  })
}

import { test, assert, assertEqual } from '../shim/harness.js'
import {
  reconcileAreas,
  writeBackRoutes,
  resolveAreaForRoute,
  effectiveAreaIndex,
  listAreaConflicts,
  upsertArea,
  mergeSnapshots,
  SOURCE_IDB,
  SOURCE_LOCAL,
} from '@/domain/area-recovery'

function area(id, code, factory, extra = {}) {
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

function route(id, code, extra = {}) {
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
  await test('重开后按 TEST-X2 仍能从主库/本地副本合并出原登记号', () => {
    const idb = [area(1, 'AREA-0001', '一厂', { _source: SOURCE_IDB, _updatedAt: 1000 })]
    // 另一窗口的迟到保存只落在本地副本
    const local = [
      area(7, 'TEST-X2', '二厂', { _source: SOURCE_LOCAL, _updatedAt: 2000 }),
    ]
    const result = reconcileAreas(idb, local)
    const codes = result.rows.map((r) => r.区域编号)
    assert(codes.includes('TEST-X2'), 'TEST-X2 必须出现在恢复后的台账')
    assert(codes.includes('AREA-0001'), '主库已有登记不能丢')
    const report = effectiveAreaIndex(result.rows)
    assert(report.has('TEST-X2'), 'TEST-X2 应为有效区域号')
  })

  await test('重复提交（同号同内容、双端各一份）只保留一个有效区域号', () => {
    const idb = [area(1, 'TEST-X2', '二厂', { _source: SOURCE_IDB, _updatedAt: 2000 })]
    const local = [
      area(99, 'TEST-X2', '二厂', { _source: SOURCE_LOCAL, _updatedAt: 1000 }),
    ]
    const result = reconcileAreas(idb, local)
    assertEqual(result.rows.length, 1, '同内容重复登记应合并为一条')
    assertEqual(result.deduped, 1, '应报告 1 条去重')
    assertEqual(result.rows[0]._source, SOURCE_IDB, '保留最新落盘（主库）那条')
  })

  await test('同号不同厂区不能无声替换，双方挂待核冲突', () => {
    const idb = [area(1, 'TEST-X2', '一厂', { _source: SOURCE_IDB, _updatedAt: 1000 })]
    const local = [
      area(2, 'TEST-X2', '二厂', { _source: SOURCE_LOCAL, _updatedAt: 2000 }),
    ]
    const result = reconcileAreas(idb, local)
    assertEqual(result.rows.length, 2, '两份不一致登记都要保留')
    assertEqual(result.conflicts, 2, '两条都标待核')
    assert(result.rows.every((r) => r._conflict && r._conflictWith), '冲突信息必须完整')
    assertEqual(effectiveAreaIndex(result.rows).size, 0, '待核区域号不算可接续的有效登记')
    assertEqual(listAreaConflicts(result.rows).length, 2)
  })

  await test('已撤回登记保留在台账但不进入有效索引', () => {
    const rows = [
      area(1, 'TEST-OLD', '一厂', { status: '已撤回', pending: false }),
      area(2, 'TEST-NEW', '一厂'),
    ]
    const result = reconcileAreas(rows, [])
    assertEqual(result.rows.length, 2, '撤回行不删除')
    const index = effectiveAreaIndex(result.rows)
    assert(!index.has('TEST-OLD'), '撤回号不可接续')
    assert(index.has('TEST-NEW'), '有效号可接续')
  })

  await test('恢复结果回写路线清单：已恢复/待核/未匹配三态', () => {
    const areas = reconcileAreas(
      [area(1, 'TEST-X2', '二厂')],
      [
        area(2, 'TEST-CF', '一厂', { 所属厂区: '一厂' }),
        area(3, 'TEST-CF', '二厂', { 所属厂区: '二厂' }),
      ],
    ).rows
    const routes = [
      route(1, 'TEST-X2'),
      route(2, 'TEST-CF'),
      route(3, 'TEST-GONE'),
      route(4, ''),
    ]
    const result = writeBackRoutes(routes, areas)
    const byId = Object.fromEntries(result.routes.map((r) => [r.id, r]))
    assertEqual(byId[1].恢复状态, '已恢复')
    assertEqual(byId[2].恢复状态, '待核', '冲突号在路线上标待核，不能静默接续')
    assertEqual(byId[3].恢复状态, '未匹配')
    assertEqual(byId[4].恢复状态, '', '未绑定区域的路线不臆造状态')
    assertEqual(result.linked, 1)
    assertEqual(result.unmatched, 1)
  })

  await test('路线详情按区域编号解析回同一份区域台账', () => {
    const areas = reconcileAreas([area(1, 'TEST-X2', '二厂')], []).rows
    const found = resolveAreaForRoute(route(5, 'TEST-X2'), areas)
    assert(found && found.区域编号 === 'TEST-X2', '路线必须回到台账里的原登记')
    assertEqual(resolveAreaForRoute(route(6, 'NOPE'), areas), null)
  })

  await test('upsertArea：幂等键与同内容重复不建新号，异内容挂冲突', () => {
    let state = upsertArea([], area(1, 'TEST-X2', '二厂', { _idempotencyKey: 'k1' }))
    assert(state.created && state.rows.length === 1)

    const retry = upsertArea(state.rows, area(2, 'TEST-X2', '二厂', { _idempotencyKey: 'k1' }))
    assertEqual(retry.created, false, '同一幂等键重复提交不新增')
    assertEqual(retry.rows.length, 1)

    const sameContent = upsertArea(retry.rows, area(3, 'TEST-X2', '二厂'))
    assertEqual(sameContent.created, false, '同号同内容也不新增')

    const conflict = upsertArea(sameContent.rows, area(4, 'TEST-X2', '一厂'))
    assert(conflict.conflict && conflict.rows.length === 2, '同号不同厂区挂冲突而非覆盖')
    assert(conflict.rows.every((r) => r._conflict), '新旧两份都留待核痕迹')
  })

  await test('mergeSnapshots：旧缓存不能整包覆盖已落盘的新保存，按行取新版本', () => {
    const idb = {
      area: [
        area(1, 'AREA-0001', '一厂', { _source: SOURCE_IDB, _updatedAt: 1000, 附注: '旧版本' }),
      ],
      route: [route(1, 'AREA-0001')],
    }
    const local = {
      area: [
        area(1, 'AREA-0001', '一厂', { _source: SOURCE_LOCAL, _updatedAt: 3000, 附注: '新落盘' }),
        area(2, 'TEST-X2', '二厂', { _source: SOURCE_LOCAL, _updatedAt: 3000 }),
      ],
    }
    const merged = mergeSnapshots(idb, local)
    assertEqual(merged.area.length, 2, '本地新登记必须保留')
    const row1 = merged.area.find((r) => r.id === 1)
    assertEqual(row1.附注, '新落盘', '同一行取落盘时间更新的版本')
    assertEqual(merged.route.length, 1, '主库独有模块原样保留')
  })
}

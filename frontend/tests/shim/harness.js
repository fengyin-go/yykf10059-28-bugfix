// 极简断言框架，避免引入第三方测试依赖。
// 计数写入全局：esbuild 打包多份模块单例时也能正确汇总。
const globalCounters = (globalThis.__PATROL_TEST_STATS__ ??= { passed: 0, failed: 0 })
const failures = []

export function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      globalCounters.passed += 1
      console.log(`  ✓ ${name}`)
    })
    .catch((error) => {
      globalCounters.failed += 1
      failures.push({ name, error })
      console.log(`  ✗ ${name}`)
      console.log(`    ${error?.stack ?? error}`)
    })
}

export function assert(condition, message) {
  if (!condition) throw new Error(message || '断言失败')
}

export function assertEqual(actual, expected, message) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) {
    throw new Error(`${message ?? '值不相等'}\n    期望: ${e}\n    实际: ${a}`)
  }
}

export async function run(name, suites) {
  console.log(`\n${name}`)
  for (const suite of suites) {
    await suite
  }
  return stats()
}

export function stats() {
  return { ...globalCounters }
}

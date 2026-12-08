// 用项目自带 esbuild 把测试套件（含 @ 别名）打包到临时目录后执行，不引入额外依赖。
import { build } from 'esbuild'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const outDir = path.join(root, 'node_modules', '.test-build')
await rm(outDir, { recursive: true, force: true })
await mkdir(outDir, { recursive: true })

const suites = ['recovery.test.mjs', 'persistence.test.mjs']

for (const suite of suites) {
  const entry = path.join(root, 'tests', 'suites', suite)
  const outfile = path.join(outDir, suite.replace('.mjs', '.mjs'))
  await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outfile,
    alias: {
      '@': path.join(root, 'src'),
    },
    logLevel: 'warning',
  })
}

const runner = `
import recovery from ${JSON.stringify(pathToFileURL(path.join(outDir, 'recovery.test.mjs')).href)}
import persistence from ${JSON.stringify(pathToFileURL(path.join(outDir, 'persistence.test.mjs')).href)}
await recovery()
await persistence()
const result = globalThis.__PATROL_TEST_STATS__ ?? { passed: 0, failed: 0 }
console.log('\\n总计：' + result.passed + ' 通过，' + result.failed + ' 失败')
process.exit(result.failed > 0 ? 1 : 0)
`
const runnerPath = path.join(outDir, 'runner.mjs')
await writeFile(runnerPath, runner)

await import(pathToFileURL(runnerPath).href)

// 应用代码含长期心跳定时器，测试结论已产出后显式退出，不等待间隔
process.exit(0)

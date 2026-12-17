import { readFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const KIB = 1024

export const BUNDLE_BUDGETS = {
  // Quiet Precision 重设计后样式收敛到约 79 KiB；内置 Noto Sans SC Variable 的按需 unicode-range 分片表
  // 新增约 30 KiB gzip（总计约 108.4 KiB），预算相应上调到 112 KiB，保留约 3.6 KiB 余量。
  totalCssGzip: 112 * KIB,
  // 移动端恢复门禁保留在统一请求层，入口只增加极小的按需加载开销。
  // 状态栏新增连接探针与重连提示（自适应轮询 + 内置 toast）后，入口文件小幅增长。
  entryFileGzip: 57 * KIB + 384,
  // 页面偏好恢复后无条件加载的 mount-app 也计入启动面；分块与恢复客户端增加约 7 KB。
  // 重设计后的功能栏品牌标、标签与导航图标进入启动面（约 297.6 KiB）。
  // 其后新增的界面文案、终端 P 品牌标与移动端判断又增加约 1.9 KiB（约 301.8 KiB），预留约 2.2 KiB 余量。
  // 实验功能（设置分区、开关 Hook）与 Bots 路由、侧栏懒加载入口进入启动面后贴线（约 304.03 KiB），上调 1 KiB。
  // 压缩阈值的模式文案与「压缩期间已排队」提示进入 i18n 启动包后约 312.57 kB，再留 1 KiB。
  // 内置字体开关状态与双语文案（设置项 + 关于页字体许可标题）进入启动面后约 313.66 kB，再留约 1.7 kB。
  entryStaticJsGzip: 308 * KIB,
  markdownSurfaceGzip: 330 * KIB,
  largestJsGzip: 245 * KIB,
  chunks: {
    'vendor-react': 100 * KIB,
    'vendor-state': 6 * KIB,
    'vendor-ui': 12 * KIB,
    'vendor-xyflow': 65 * KIB,
    'vendor-motion': 50 * KIB,
    'vendor-markdown': 145 * KIB,
    'vendor-markdown-plugins': 105 * KIB,
    'vendor-shiki-runtime': 70 * KIB,
  },
}

const ROUTE_SOURCES = [
  'src/features/chat/ChatPage.tsx',
  'src/features/chat/ChatHistoryPage.tsx',
  'src/features/assets/AssetsPage.tsx',
  'src/features/channels/ChannelsPage.tsx',
  'src/features/schedules/SchedulesPage.tsx',
  'src/features/config/ConfigPage.tsx',
  'src/features/plugins/PluginsPage.tsx',
  'src/features/memory/MemoryPage.tsx',
  'src/features/mcp/McpPage.tsx',
  'src/features/skills/SkillsPage.tsx',
  'src/features/workflows/WorkflowsPage.tsx',
]

const REACT_BITS_DYNAMIC_SOURCES = [
  'src/components/react-bits/AnimatedList.tsx',
  'src/components/react-bits/ClickSpark.tsx',
]

function formatSize(bytes) {
  return `${(bytes / 1000).toFixed(2)} kB`
}

function unique(values) {
  return [...new Set(values)]
}

function staticClosure(manifest, startKey) {
  const visited = new Set()
  const visit = (key) => {
    if (visited.has(key)) return
    visited.add(key)
    for (const dependency of manifest[key]?.imports || []) visit(dependency)
  }
  visit(startKey)
  return visited
}

export function initialApplicationClosure(manifest, entryKey) {
  const closure = staticClosure(manifest, entryKey)
  const mount = 'src/mount-app.tsx'
  // 页面状态恢复后会无条件加载应用壳；预算应把它算进启动面，而非误算成 Markdown 懒加载。
  if (manifest[entryKey]?.dynamicImports?.includes(mount)) {
    for (const key of staticClosure(manifest, mount)) closure.add(key)
  }
  return closure
}

function findStaticCycle(manifest) {
  const visited = new Set()
  const active = new Set()
  const path = []

  const visit = (key) => {
    if (active.has(key)) return [...path.slice(path.indexOf(key)), key]
    if (visited.has(key)) return null
    visited.add(key)
    active.add(key)
    path.push(key)
    for (const dependency of manifest[key]?.imports || []) {
      const cycle = visit(dependency)
      if (cycle) return cycle
    }
    path.pop()
    active.delete(key)
    return null
  }

  for (const key of Object.keys(manifest)) {
    const cycle = visit(key)
    if (cycle) return cycle
  }
  return null
}

// node_modules 是指向别处的软链时（git worktree 共用主检出的依赖），Vite 按真实路径记键，
// 依赖会写成 ../../<主检出>/node_modules/...；这里还原成项目内的 node_modules/...，
// 否则按路径前缀写的 Shiki 检查在这种检出里全部误报。
export function normalizeManifestKeys(manifest) {
  const normalize = (key) => {
    if (!key.startsWith('../')) return key
    const index = key.indexOf('/node_modules/')
    return index === -1 ? key : key.slice(index + 1)
  }
  return Object.fromEntries(
    Object.entries(manifest).map(([key, record]) => [
      normalize(key),
      {
        ...record,
        ...(record.imports ? { imports: record.imports.map(normalize) } : {}),
        ...(record.dynamicImports ? { dynamicImports: record.dynamicImports.map(normalize) } : {}),
      },
    ]),
  )
}

export async function inspectBundle(distDirectory = resolve('dist')) {
  const manifestPath = resolve(distDirectory, '.vite/manifest.json')
  const manifest = normalizeManifestKeys(JSON.parse(await readFile(manifestPath, 'utf8')))
  const records = Object.entries(manifest)
  const fileMetrics = new Map()

  const measure = async (file) => {
    if (!fileMetrics.has(file)) {
      const contents = await readFile(resolve(distDirectory, file))
      fileMetrics.set(file, {
        raw: contents.byteLength,
        gzip: gzipSync(contents, { level: 9 }).byteLength,
      })
    }
    return fileMetrics.get(file)
  }

  for (const [, record] of records) {
    if (record.file.endsWith('.js') || record.file.endsWith('.css')) await measure(record.file)
    for (const cssFile of record.css || []) await measure(cssFile)
  }

  const keyByName = new Map(
    records.filter(([, record]) => record.name).map(([key, record]) => [record.name, key]),
  )
  const entryKey = records.find(([, record]) => record.isEntry)?.[0]
  if (!entryKey) throw new Error('Bundle manifest does not contain an application entry')

  const entryClosure = initialApplicationClosure(manifest, entryKey)
  const initialFiles = unique(
    [...entryClosure].map((key) => manifest[key]?.file).filter((file) => file?.endsWith('.js')),
  )
  const cssFiles = unique(
    records
      .flatMap(([, record]) => [record.file, ...(record.css || [])])
      .filter((file) => file.endsWith('.css')),
  )
  const jsFiles = unique(
    records.map(([, record]) => record.file).filter((file) => file.endsWith('.js')),
  )
  const developmentJsxFiles = []
  for (const file of jsFiles) {
    if (file.includes('vendor-react')) continue
    const contents = await readFile(resolve(distDirectory, file), 'utf8')
    if (/\.jsxDEV\)\(/.test(contents)) developmentJsxFiles.push(file)
  }
  const initialJsGzip = initialFiles.reduce((total, file) => total + fileMetrics.get(file).gzip, 0)
  const totalCssGzip = cssFiles.reduce((total, file) => total + fileMetrics.get(file).gzip, 0)
  const largestJs = jsFiles
    .map((file) => ({ file, ...fileMetrics.get(file) }))
    .sort((left, right) => right.gzip - left.gzip)[0]
  const markdownKey = keyByName.get('MarkdownMessage')
  const markdownClosure = markdownKey ? staticClosure(manifest, markdownKey) : new Set()
  const markdownSurfaceFiles = unique(
    [...markdownClosure]
      .filter((key) => !entryClosure.has(key))
      .map((key) => manifest[key]?.file)
      .filter((file) => file?.endsWith('.js')),
  )
  const markdownSurfaceGzip = markdownSurfaceFiles.reduce(
    (total, file) => total + fileMetrics.get(file).gzip,
    0,
  )

  return {
    cssFiles,
    developmentJsxFiles,
    entryClosure,
    entryKey,
    fileMetrics,
    initialJsGzip,
    keyByName,
    largestJs,
    manifest,
    manifestPath,
    markdownSurfaceGzip,
    records,
    totalCssGzip,
  }
}

export function validateBundle(report, budgets = BUNDLE_BUDGETS) {
  const failures = []
  const check = (label, actual, limit) => {
    if (actual > limit) failures.push(`${label}: ${formatSize(actual)} > ${formatSize(limit)}`)
  }

  const entry = report.manifest[report.entryKey]
  if (report.developmentJsxFiles.length) {
    failures.push(
      `development JSX runtime emitted in production: ${report.developmentJsxFiles.join(', ')}`,
    )
  }
  check('total CSS gzip', report.totalCssGzip, budgets.totalCssGzip)
  check('entry file gzip', report.fileMetrics.get(entry.file).gzip, budgets.entryFileGzip)
  check('entry static JS gzip', report.initialJsGzip, budgets.entryStaticJsGzip)
  check('Markdown surface gzip', report.markdownSurfaceGzip, budgets.markdownSurfaceGzip)
  check('largest JS chunk gzip', report.largestJs.gzip, budgets.largestJsGzip)

  for (const [name, limit] of Object.entries(budgets.chunks)) {
    const key = report.keyByName.get(name)
    if (!key) {
      failures.push(`missing stable chunk: ${name}`)
      continue
    }
    check(`${name} gzip`, report.fileMetrics.get(report.manifest[key].file).gzip, limit)
  }

  // Dockview 分屏已退役（规格 v2 第 9.1 节；A4 卸载了 dockview-react）：任何路由都不应再打出分屏运行时，
  // 依赖被重新引入时这里与下方的 eager 依赖图检查都会报出来。
  if (report.keyByName.has('vendor-dockview'))
    failures.push('retired split-view vendor must not be bundled')
  // 会话页的欢迎页与示例卡片已退役（新任务入口是主页草稿与派发浮层）：欢迎特效不应再被打包。
  if (report.manifest['src/features/chat/WelcomeEffects.tsx'])
    failures.push('retired welcome effects must not be bundled')

  const cycle = findStaticCycle(report.manifest)
  if (cycle) failures.push(`static chunk cycle: ${cycle.join(' -> ')}`)

  const eagerVendorNames = new Set(
    [...report.entryClosure].map((key) => report.manifest[key]?.name).filter(Boolean),
  )
  for (const name of [
    'vendor-dockview',
    'vendor-markdown',
    'vendor-markdown-plugins',
    'vendor-motion',
    'vendor-shiki-runtime',
    'vendor-xyflow',
  ]) {
    if (eagerVendorNames.has(name)) failures.push(`route-only vendor is eager: ${name}`)
  }
  // 原生组件宿主（A7，计划 §4.6）：htm 与 src/features/custom-ui/ 只能从懒加载边界进入，入口闭包里出现即失败。
  // 共享 chunk 在清单里以 _<name>-<hash>.js 为键，源码键只出现在入口与动态入口上；所以同时按键与 chunk 名判断，
  // 源码层面的完整静态闭包由 runtime/tests/frontend-boundaries.test.mjs 守住。
  for (const key of report.entryClosure) {
    const chunkName = report.manifest[key]?.name || ''
    if (
      key.startsWith('src/features/custom-ui/') ||
      key.includes('node_modules/htm/') ||
      /^htm(?:[.-]|$)/.test(chunkName)
    )
      failures.push(`native component host is eager: ${key}`)
  }

  for (const source of ROUTE_SOURCES) {
    if (!report.manifest[source]?.isDynamicEntry) failures.push(`route is not lazy: ${source}`)
  }

  const dynamicShiki = (prefix) =>
    report.records.filter(([key, record]) => key.startsWith(prefix) && record.isDynamicEntry).length
  if (dynamicShiki('node_modules/@shikijs/langs/dist/') < 40)
    failures.push('Shiki grammar modules are not preserved as dynamic entries')
  if (dynamicShiki('node_modules/@shikijs/themes/dist/') < 20)
    failures.push('Shiki theme modules are not preserved as dynamic entries')
  if (!report.manifest['node_modules/shiki/dist/wasm.mjs']?.isDynamicEntry)
    failures.push('Shiki wasm is not preserved as a dynamic entry')

  const entryCss = new Set(entry.css || [])
  if ([...entryCss].some((file) => file.includes('react-bits')))
    failures.push('React Bits CSS is owned by the application entry')
  // 多个页面共用 React Bits 组件时，CSS 会随共享 chunk 一起打包；
  // 只要消费方的静态依赖闭包里能加载到 react-bits CSS 即视为归属正确。
  const transitiveCss = (key) => {
    const visited = new Set()
    const css = new Set()
    const walk = (current) => {
      if (visited.has(current)) return
      visited.add(current)
      const record = report.manifest[current]
      if (!record) return
      for (const file of record.css || []) css.add(file)
      for (const imported of record.imports || []) walk(imported)
    }
    walk(key)
    return css
  }
  for (const source of REACT_BITS_DYNAMIC_SOURCES) {
    const css = transitiveCss(source)
    if (![...css].some((file) => file.includes('react-bits')))
      failures.push(`React Bits CSS is not attached to its consumer: ${source}`)
  }

  return failures
}

export async function auditBundle(distDirectory = resolve('dist')) {
  const report = await inspectBundle(distDirectory)
  const failures = validateBundle(report)
  const rows = [
    ['entry', report.entryKey],
    ['ChatPage', 'src/features/chat/ChatPage.tsx'],
    ['MarkdownMessage', report.keyByName.get('MarkdownMessage')],
    ...Object.keys(BUNDLE_BUDGETS.chunks).map((name) => [name, report.keyByName.get(name)]),
    ['Shiki wasm', 'node_modules/shiki/dist/wasm.mjs'],
  ]

  console.log(`Bundle audit: ${report.manifestPath}`)
  for (const [label, key] of rows) {
    const file = report.manifest[key]?.file
    const size = file && report.fileMetrics.get(file)
    if (size) console.log(`  ${label}: ${formatSize(size.raw)} / ${formatSize(size.gzip)} gzip`)
  }
  console.log(`  entry static JS: ${formatSize(report.initialJsGzip)} gzip`)
  console.log(`  Markdown surface: ${formatSize(report.markdownSurfaceGzip)} gzip`)
  console.log(`  total CSS: ${formatSize(report.totalCssGzip)} gzip`)

  if (failures.length) throw new Error(`Bundle budget failed:\n- ${failures.join('\n- ')}`)
  console.log('Bundle budget passed')
  return report
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) await auditBundle()

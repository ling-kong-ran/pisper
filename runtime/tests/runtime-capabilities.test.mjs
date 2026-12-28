import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { requiredRuntimeFeature } from '../http/api-handler.mjs'
import { AgentRuntimeService } from '../runtime/agent-runtime.mjs'
import { resolveRuntimeCapabilities } from '../runtime-capabilities.mjs'

const unavailableModules = {
  childProcess: false,
  workerThreads: false,
  sqlite: false,
  wasm: false,
}

test('mobile embedded profile derives degradation from actual host modules', async () => {
  const capabilities = await resolveRuntimeCapabilities({
    environment: { PISPER_RUNTIME_PROFILE: 'mobile-embedded' },
    moduleSupport: unavailableModules,
  })

  assert.equal(capabilities.profile, 'mobile-embedded')
  assert.equal(capabilities.engine, 'node')
  assert.equal(capabilities.features.chat, true)
  assert.equal(capabilities.features.sessions, true)
  assert.equal(capabilities.features.providers, true)
  assert.equal(capabilities.features.filesystem, true)
  assert.equal(capabilities.features.shell, false)
  assert.equal(capabilities.features.vcs, false)
  assert.equal(capabilities.features.memory, false)
  assert.equal(capabilities.features.plugins, false)
  assert.equal(capabilities.features.computerUse, false)
  assert.equal(capabilities.features.workflows, false)
  assert.deepEqual(capabilities.tools, [
    'component_create',
    'edit',
    'generate_visual',
    'ls',
    'mobile_device',
    'read',
    'skill_create',
    'web_search',
    'write',
  ])
})

test('iOS embedded profile disables process execution even when Node exposes child_process', async () => {
  const capabilities = await resolveRuntimeCapabilities({
    environment: {
      PISPER_RUNTIME_PROFILE: 'mobile-embedded',
      PISPER_RUNTIME_PLATFORM: 'ios',
    },
    moduleSupport: {
      childProcess: true,
      workerThreads: true,
      sqlite: true,
      wasm: true,
    },
  })

  assert.equal(capabilities.features.processes, false)
  assert.equal(capabilities.features.shell, false)
  assert.equal(capabilities.features.vcs, false)
  for (const unavailable of ['bash', 'grep', 'find']) {
    assert.equal(capabilities.tools.includes(unavailable), false, unavailable)
  }
})

test('store profile disables dynamic execution even when Node exposes the modules', async () => {
  const capabilities = await resolveRuntimeCapabilities({
    environment: { PISPER_RUNTIME_PROFILE: 'mobile-store' },
    moduleSupport: {
      childProcess: true,
      workerThreads: true,
      sqlite: true,
      wasm: true,
    },
  })

  assert.equal(capabilities.profile, 'mobile-store')
  assert.equal(capabilities.features.processes, false)
  assert.equal(capabilities.features.shell, false)
  assert.equal(capabilities.features.vcs, false)
  assert.equal(capabilities.features.workers, false)
  assert.equal(capabilities.features.plugins, false)
  assert.equal(capabilities.features.mcp, false)
  assert.equal(capabilities.features.computerUse, false)
  for (const unavailable of ['bash', 'grep', 'find', 'plugin_create', 'mcp_list', 'mcp_manage']) {
    assert.equal(capabilities.tools.includes(unavailable), false, unavailable)
  }
})

test('unknown profile cannot claim unavailable capabilities', async () => {
  const capabilities = await resolveRuntimeCapabilities({
    environment: { PISPER_RUNTIME_PROFILE: 'invented-mobile-runtime' },
    moduleSupport: unavailableModules,
  })

  assert.equal(capabilities.profile, 'desktop')
  assert.equal(capabilities.features.processes, false)
  assert.equal(capabilities.features.memory, false)
  assert.equal(capabilities.features.workers, false)
  assert.equal(capabilities.features.computerUse, true)
})

test('embedded mobile profile keeps supported Node services without automation or desktop bridges', async () => {
  const capabilities = await resolveRuntimeCapabilities({
    environment: { PISPER_RUNTIME_PROFILE: 'mobile-embedded' },
    moduleSupport: {
      childProcess: true,
      workerThreads: true,
      sqlite: true,
      wasm: true,
    },
  })

  assert.equal(capabilities.features.shell, true)
  assert.equal(capabilities.features.vcs, true)
  assert.equal(capabilities.features.memory, true)
  assert.equal(capabilities.features.workflows, false)
  assert.equal(capabilities.features.terminal, false)
  assert.equal(capabilities.features.browserAutomation, false)
  assert.equal(capabilities.features.computerUse, false)
  assert.equal(capabilities.features.remoteAccess, false)
  assert.equal(capabilities.features.desktopPet, false)
})

test('embedded profile initializes the shared Agent runtime with only supported tools', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-runtime-capabilities-'))
  const capabilities = await resolveRuntimeCapabilities({
    environment: { PISPER_RUNTIME_PROFILE: 'mobile-embedded' },
    moduleSupport: unavailableModules,
  })
  const runtime = new AgentRuntimeService({ cwd: directory, dataDir: directory, capabilities })
  t.after(async () => {
    await runtime.dispose()
    await rm(directory, { recursive: true, force: true })
  })

  await runtime.init()
  const created = await runtime.createSession('Mobile session')
  const value = await runtime.getOrCreateSession(created.id)
  const tools = value.session
    .getAllTools()
    .map((tool) => tool.name)
    .sort()

  assert.equal(value.session.sessionId, created.id)
  assert.ok(tools.includes('read'))
  assert.ok(tools.includes('edit'))
  assert.ok(tools.includes('web_search'))
  assert.ok(tools.includes('mobile_device'))
  // 原生组件不需要编译器：手机嵌入式 Runtime 也提供 component_create。
  assert.ok(tools.includes('component_create'))
  for (const unavailable of [
    'bash',
    'grep',
    'find',
    'memory_search',
    'mcp_list',
    'plugin_create',
    'spawn_agent',
    'get_plan',
  ]) {
    assert.equal(tools.includes(unavailable), false, unavailable)
  }

  const catalog = await runtime.getPlugins(created.id)
  const catalogTools = catalog.tools.map((tool) => tool.id)
  assert.ok(catalogTools.includes('read'))
  assert.ok(catalogTools.includes('web_search'))
  assert.equal(catalogTools.includes('bash'), false)
  assert.equal(catalogTools.includes('memory_search'), false)
  assert.equal(catalogTools.includes('mcp_list'), false)
  assert.equal(
    catalog.tools.some((tool) => tool.id === 'computer_use'),
    false,
  )
  assert.equal(
    catalog.plugins.some((plugin) => plugin.name === 'Computer Use'),
    false,
  )
  assert.equal(
    catalog.plugins.some((plugin) => !plugin.builtIn),
    false,
  )
})

test('capability-gated API groups map to their owning runtime feature', () => {
  assert.equal(requiredRuntimeFeature('/api/memory'), 'memory')
  assert.equal(requiredRuntimeFeature('/api/plugins', 'GET'), '')
  assert.equal(requiredRuntimeFeature('/api/plugins', 'PUT'), '')
  assert.equal(requiredRuntimeFeature('/api/plugins/inspect', 'POST'), 'plugins')
  assert.equal(requiredRuntimeFeature('/api/plugins/web-search/test', 'POST'), 'webSearch')
  assert.equal(requiredRuntimeFeature('/api/sessions/one/vcs/changes'), 'vcs')
  assert.equal(requiredRuntimeFeature('/api/sessions/one/goal'), 'goals')
  assert.equal(requiredRuntimeFeature('/api/workflows/one/run'), 'workflows')
  assert.equal(requiredRuntimeFeature('/api/providers'), '')
  assert.equal(requiredRuntimeFeature('/api/sessions'), '')
})

test('原生组件能力：三种档案都提供且不让桌面变成降级；新接口按能力门控，旧组件接口不受影响', async () => {
  const full = { childProcess: true, workerThreads: true, sqlite: true, wasm: true }
  for (const profile of ['desktop', 'mobile-embedded', 'mobile-store']) {
    const capabilities = await resolveRuntimeCapabilities({
      environment: { PISPER_RUNTIME_PROFILE: profile },
      moduleSupport: profile === 'desktop' ? full : unavailableModules,
    })
    assert.equal(capabilities.features['components.native'], true, profile)
  }
  const desktop = await resolveRuntimeCapabilities({ environment: {}, moduleSupport: full })
  assert.equal(desktop.degraded, false)
  for (const path of [
    '/api/custom-ui/instances',
    '/api/custom-ui/instances/abc',
    '/api/custom-ui/components/demo/r/0123456789abcdef01234567/component.js',
    '/api/custom-ui/components/demo/describe',
    '/api/custom-ui/components/demo/fetch',
    '/api/custom-ui/provider-session',
    '/api/custom-ui/components/demo/provider-request',
    '/api/custom-ui/components/demo/storage/key',
    '/api/custom-ui/components/demo/errors',
    '/api/custom-ui/components/demo/session',
    '/api/custom-ui/components/demo/versions',
    '/api/custom-ui/components/demo/versions/2/diff',
    '/api/custom-ui/components/demo/versions/2/restore',
    '/api/custom-ui/components/demo/export',
    '/api/custom-ui/components/demo/usage',
    '/api/custom-ui/trash',
    '/api/custom-ui/trash/demo-20261031T000000Z/restore',
    '/api/custom-ui/staged/0123456789abcdef',
    '/api/custom-ui/staged/0123456789abcdef/trust',
  ]) {
    assert.equal(requiredRuntimeFeature(path), 'components.native', path)
  }
  for (const path of [
    '/api/custom-ui/components',
    '/api/custom-ui/components/demo',
    '/api/custom-ui/components/demo/views',
    '/api/custom-ui/components/demo/assets/index.html',
    '/api/custom-ui/bridge.js',
    '/api/custom-ui/import',
    '/api/custom-ui/instancesx',
  ]) {
    assert.equal(requiredRuntimeFeature(path), '', path)
  }
})

test('Pi compatibility patch removes eager optional builtin imports from headless paths', async () => {
  const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url))
  const piRoot = join(repositoryRoot, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist')
  const checks = [
    ['utils/child-process.js', /from ["']node:child_process["']/],
    ['core/resolve-config-value.js', /from ["'](?:node:)?child_process["']/],
    ['core/exec.js', /from ["']node:child_process["']/],
    ['core/tools/grep.js', /from ["'](?:node:)?child_process["']/],
    ['core/tools/find.js', /from ["'](?:node:)?child_process["']/],
    ['utils/image-resize.js', /from ["']node:worker_threads["']/],
  ]
  for (const [file, eagerImport] of checks) {
    assert.doesNotMatch(await readFile(join(piRoot, file), 'utf8'), eagerImport, file)
  }
})

test('image asset capability follows worker/WASM support independently of workflows and plugin enablement', async () => {
  const capabilities = await resolveRuntimeCapabilities({
    environment: { PISPER_RUNTIME_PROFILE: 'mobile-embedded' },
    moduleSupport: { childProcess: false, workerThreads: true, sqlite: false, wasm: true },
  })
  assert.equal(capabilities.features.workflows, false)
  assert.equal(capabilities.features.plugins, false)
  assert.equal(capabilities.features.imageAssets, true)
  assert.ok(capabilities.tools.includes('image_assets'))
  assert.equal(requiredRuntimeFeature('/api/game-assets/projects'), 'imageAssets')
  const unsupported = await resolveRuntimeCapabilities({
    environment: { PISPER_RUNTIME_PROFILE: 'mobile-store' },
    moduleSupport: { childProcess: false, workerThreads: true, sqlite: false, wasm: true },
  })
  assert.equal(unsupported.features.imageAssets, false)
  assert.equal(unsupported.tools.includes('image_assets'), false)
})

test('codemode is a desktop capability; mobile profiles report it unsupported', async () => {
  const desktop = await resolveRuntimeCapabilities({
    environment: { PISPER_RUNTIME_PROFILE: 'desktop' },
    moduleSupport: { childProcess: true, workerThreads: true, sqlite: true, wasm: true },
  })
  assert.equal(desktop.features.codemode, true)
  assert.ok(desktop.tools.includes('codemode'))
  const noWasm = await resolveRuntimeCapabilities({
    environment: { PISPER_RUNTIME_PROFILE: 'desktop' },
    moduleSupport: { childProcess: true, workerThreads: true, sqlite: true, wasm: false },
  })
  assert.equal(noWasm.features.codemode, false)
  for (const profile of ['mobile-embedded', 'mobile-store']) {
    const mobile = await resolveRuntimeCapabilities({
      environment: { PISPER_RUNTIME_PROFILE: profile },
      moduleSupport: { childProcess: true, workerThreads: true, sqlite: true, wasm: true },
    })
    assert.equal(mobile.features.codemode, false)
    assert.equal(mobile.tools.includes('codemode'), false)
  }
})

// Pi 的内置 mcp / tool-search 会从 agentDir/mcp.json 再起一套 MCP，与 McpService、discover_tools 重复；
// 扩展工厂只允许 Pisper 自己的扩展和按能力开启的 codemode。
test('Pi built-in MCP and tool-search extensions stay out of the agent runtime', async () => {
  const source = await readFile(
    fileURLToPath(new URL('../runtime/agent-runtime.mjs', import.meta.url)),
    'utf8',
  )
  assert.doesNotMatch(source, /builtInExtensions/)
  assert.doesNotMatch(source, /extensions\/(?:mcp|tool-search)\//)
  const loader = await readFile(
    fileURLToPath(new URL('../runtime/pi-coding-agent.mjs', import.meta.url)),
    'utf8',
  )
  assert.doesNotMatch(loader, /extensions\/index\.js|extensions\/(?:mcp|tool-search)\//)
  const factories = source.match(/extensionFactories: \[([\s\S]*?)\],/)?.[1] || ''
  assert.deepEqual(factories.match(/\b(?:pisper\w+Extension|create\w+Extension)\b/g), [
    'createCodemodeExtension',
    'pisperPromptExtension',
    'pisperCompactionExtension',
    'createSettleBarrierExtension',
    'pisperToolOutputBudgetExtension',
  ])
})

test('desktop sessions activate codemode on demand (MCP/custom), expose saved_output, and defer subagent management tools', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-runtime-codemode-'))
  const capabilities = await resolveRuntimeCapabilities({
    environment: { PISPER_RUNTIME_PROFILE: 'desktop' },
    moduleSupport: { childProcess: true, workerThreads: true, sqlite: true, wasm: true },
  })
  const runtime = new AgentRuntimeService({ cwd: directory, dataDir: directory, capabilities })
  t.after(async () => {
    await runtime.dispose()
    await rm(directory, { recursive: true, force: true })
  })
  await runtime.init()

  // 普通纯代码会话（有 bash、无 MCP）：不挂 codemode，直出 saved_output 与 spawn_agent，隐藏多 Agent 管理工具。
  const plain = await runtime.getOrCreateSession((await runtime.createSession('Plain')).id)
  const plainTools = plain.session.getActiveToolNames()
  assert.equal(plainTools.includes('codemode'), false)
  assert.equal(plainTools.includes('saved_output'), true)
  assert.equal(plainTools.includes('spawn_agent'), true)
  assert.equal(plainTools.includes('wait_agent'), false)
  // 没有 codemode 就没有脚本，也就不注册脚本里的等待。
  assert.equal(plain.session.getToolDefinition('sleep'), undefined)

  // 会话连了 MCP 工具时，默认 full 模式按场景自动激活 codemode。
  const originalCreateMcpTools = runtime.mcp.createToolDefinitions.bind(runtime.mcp)
  runtime.mcp.createToolDefinitions = async () => [
    {
      name: 'mcp__demo__ping',
      label: 'ping',
      description: 'Ping\nRemote MCP server: demo.',
      parameters: { type: 'object', properties: {} },
      async execute() {
        return { content: [{ type: 'text', text: 'pong' }], details: {} }
      },
    },
  ]
  const mcpSession = await runtime.getOrCreateSession((await runtime.createSession('With MCP')).id)
  assert.equal(mcpSession.session.getActiveToolNames().includes('codemode'), true)
  // sleep 只有脚本调得到：不声明给模型，也不会被 discover_tools 搜出来。
  assert.equal(mcpSession.session.getActiveToolNames().includes('sleep'), false)
  assert.equal(mcpSession.session.getCallableToolNames().includes('sleep'), true)
  assert.equal(mcpSession.session.getCallableToolNames().includes('spawn_agent'), true)
  assert.equal(runtime.optionalToolNames(mcpSession).includes('sleep'), false)
  runtime.mcp.createToolDefinitions = originalCreateMcpTools

  // custom 模式显式勾选 codemode 照常启用，并挂载嵌套调用审批钩子。
  await writeFile(
    join(directory, 'pisper.json'),
    JSON.stringify({ toolMode: 'custom', enabledTools: ['read', 'write', 'codemode'] }),
  )
  const scripted = await runtime.getOrCreateSession((await runtime.createSession('Script')).id)
  assert.ok(scripted.session.getActiveToolNames().includes('codemode'))
  // 嵌套调用钩子随会话创建安装：脚本里的工具调用走 agent.beforeToolCall。
  assert.equal(
    Object.getOwnPropertySymbols(scripted.session).some(
      (symbol) => symbol.description === 'pisper.nested-tool-call-patch',
    ),
    true,
  )
})

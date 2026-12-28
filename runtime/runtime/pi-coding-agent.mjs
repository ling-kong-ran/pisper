// Pi 引擎的头部模块：只加载引擎的聚焦头部子模块（headless 核心），
// 避免直接 import 引擎入口时拉起 CLI/TUI 相关模块导致启动变慢或引入副作用。
// 这里集中 re-export 引擎的核心能力，供 Pisper 其余代码统一使用。
import { constants } from 'node:fs'
import { access as fsAccess, readFile as fsReadFile } from 'node:fs/promises'
import { installNestedToolCallHooks } from './nested-tool-calls.mjs'
import { installOutputLimitContinuation } from './output-limit-continuation.mjs'

// 引擎入口包会急切加载 CLI/TUI 模块；这里改为解析包内文件 URL 并按需 import 聚焦的头部模块。
const packageEntryUrl = import.meta.resolve('@earendil-works/pi-coding-agent')

function packageModule(relativePath) {
  return import(new URL(relativePath, packageEntryUrl).href)
}

const [
  compaction,
  modelRuntime,
  sessionManager,
  settingsManager,
  extensionTypes,
  truncate,
  editDiff,
  pathUtils,
  textUtils,
  messages,
  frontmatter,
  systemPrompt,
] = await Promise.all([
  packageModule('./core/compaction/index.js'),
  packageModule('./core/model-runtime.js'),
  packageModule('./core/session-manager.js'),
  packageModule('./core/settings-manager.js'),
  packageModule('./core/extensions/types.js'),
  packageModule('./core/tools/truncate.js'),
  packageModule('./core/tools/edit-diff.js'),
  packageModule('./core/tools/path-utils.js'),
  packageModule('./utils/text.js'),
  packageModule('./core/messages.js'),
  packageModule('./utils/frontmatter.js'),
  packageModule('./core/system-prompt.js'),
])

export const buildSystemPromptSections = systemPrompt.buildSystemPromptSections
export const calculateContextTokens = compaction.calculateContextTokens
export const compact = compaction.compact
export const estimateTokens = compaction.estimateTokens
export const ModelRuntime = modelRuntime.ModelRuntime
export const SessionManager = sessionManager.SessionManager
export const SettingsManager = settingsManager.SettingsManager
export const defineTool = extensionTypes.defineTool
export const DEFAULT_MAX_BYTES = truncate.DEFAULT_MAX_BYTES
export const DEFAULT_MAX_LINES = truncate.DEFAULT_MAX_LINES
export const formatSize = truncate.formatSize
export const truncateHead = truncate.truncateHead
export const applyEditsToNormalizedContent = editDiff.applyEditsToNormalizedContent
export const generateUnifiedPatch = editDiff.generateUnifiedPatch
export const normalizeToLF = editDiff.normalizeToLF
// Pi 1.5.2 起编辑按每一行原来的换行写回，不再导出整文件的 detectLineEnding；文件改动统计仍要按
// 整个文件判断 CRLF/LF，这里沿用 Pi 1.5.0 的规则：第一个换行是 \r\n 就算 CRLF。
export const detectLineEnding =
  editDiff.detectLineEnding ??
  ((content) => {
    const crlf = content.indexOf('\r\n')
    const lf = content.indexOf('\n')
    if (lf === -1 || crlf === -1) return '\n'
    return crlf < lf ? '\r\n' : '\n'
  })
// 保留预览调用方的 { bom, text } 合同；新版 Pi 将该能力命名为 splitBom。
export const stripBom = textUtils.splitBom
// 会话消息（含 bash 执行、压缩摘要等自定义类型）转换为发给模型的消息，与 Pi 代理循环同一口径。
export const convertToLlm = messages.convertToLlm
// 与引擎解析 SKILL.md 同一套 YAML frontmatter 规则，子代理定义文件沿用。
export const parseFrontmatter = frontmatter.parseFrontmatter
// Pi 1.12 起移除了 resolveReadPathAsync，改由 readCandidates + findExisting / localEntry 异步查找；
// 这里保留兼容导出，供移动端 read 与调用方沿用。
export const resolveReadPathAsync =
  pathUtils.resolveReadPathAsync ??
  (async (filePath, cwd, signal) => {
    const candidates = pathUtils.readCandidates(filePath, cwd)
    const lookup = await pathUtils.findExisting(candidates, pathUtils.localEntry, signal)
    return lookup.candidate.absolutePath
  })
export const resolveToCwd = pathUtils.resolveToCwd

// 惰性加载的引擎子模块：每个都只在首次调用时 import，减少启动开销。
export async function createAgentSession(options) {
  const runtime = await packageModule('./core/sdk.js')
  const created = await runtime.createAgentSession(options)
  // 父会话和子 Agent 都从这里创建；输出上限续跑必须装在引擎会话上，prompt 循环才会继续。
  installOutputLimitContinuation(created?.session)
  installNestedToolCallHooks(created?.session)
  hideScriptOnlyTools(created?.session)
  return created
}

// Pi 会激活 tools 里点名的每个工具，不看 exposure；只给 codemode 脚本用的工具不该声明给模型，这里摘掉。
// 不激活也照样能从脚本里调。主会话随后会自己选工具，子代理不会，所以放在两者共用的入口。
function hideScriptOnlyTools(session) {
  if (typeof session?.getAllTools !== 'function') return
  const scriptOnly = new Set(
    session
      .getAllTools()
      .filter((tool) => tool.exposure === 'codemode')
      .map((tool) => tool.name),
  )
  const active = session.getActiveToolNames()
  if (active.some((name) => scriptOnly.has(name)))
    session.setActiveToolsByName(active.filter((name) => !scriptOnly.has(name)))
}

// codemode 扩展按需加载：装配扩展时才 import，脚本沙箱（worker + QuickJS）在首次调用时才启动。
// 默认关掉 models：脚本不能绕过 Pisper 的视觉生成审批，直接调用分类器或图像模型。
export function createCodemodeExtension(options = {}) {
  return async (pi) => {
    const runtime = await packageModule('./extensions/codemode/index.js')
    return runtime.createCodemodeExtension({ models: false, ...options })(pi)
  }
}

export async function createDefaultResourceLoader(options) {
  const runtime = await packageModule('./core/resource-loader.js')
  return new runtime.DefaultResourceLoader(options)
}

export async function createDefaultPackageManager(options) {
  const runtime = await packageModule('./core/package-manager.js')
  return new runtime.DefaultPackageManager(options)
}

export async function loadSkills(options) {
  const runtime = await packageModule('./core/skills.js')
  return runtime.loadSkills(options)
}

export async function createBashTool(cwd, options) {
  const runtime = await packageModule('./core/tools/bash.js')
  return runtime.createBashTool(cwd, options)
}

export async function createLocalShellOperations(shellName, resolveShellConfig) {
  const runtime = await packageModule('./core/tools/bash.js')
  return runtime.createLocalShellOperations(shellName, resolveShellConfig)
}

export async function getShellConfig(customShellPath) {
  const runtime = await packageModule('./utils/shell.js')
  return runtime.getShellConfig(customShellPath)
}

export async function createReadTool(cwd, options) {
  const runtime = await packageModule('./core/tools/read.js')
  return runtime.createReadTool(cwd, options)
}

// 执行节点（B6）的远程会话用：同一套内置工具，换成远端的 operations。
export async function createEditTool(cwd, options) {
  const runtime = await packageModule('./core/tools/edit.js')
  return runtime.createEditTool(cwd, options)
}

export async function createWriteTool(cwd, options) {
  const runtime = await packageModule('./core/tools/write.js')
  return runtime.createWriteTool(cwd, options)
}

export async function createGrepTool(cwd, options) {
  const runtime = await packageModule('./core/tools/grep.js')
  return runtime.createGrepTool(cwd, options)
}

export async function createLsTool(cwd, options) {
  const runtime = await packageModule('./core/tools/ls.js')
  return runtime.createLsTool(cwd, options)
}

export async function createFindTool(cwd, options) {
  const runtime = await packageModule('./core/tools/find.js')
  return runtime.createFindTool(cwd, options)
}

export async function resizeImage(bytes, mimeType, options) {
  const runtime = await packageModule('./utils/image-resize.js')
  return runtime.resizeImage(bytes, mimeType, options)
}

export async function resizeImageInProcess(bytes, mimeType, options) {
  const runtime = await packageModule('./utils/image-resize-core.js')
  return runtime.resizeImageInProcess(bytes, mimeType, options)
}

export async function detectSupportedImageMimeTypeFromFile(filePath) {
  const runtime = await packageModule('./utils/mime.js')
  return runtime.detectSupportedImageMimeTypeFromFile(filePath)
}

const COMPACTABLE_IMAGE_MIME = new Set(['image/png', 'image/jpeg'])
const MAX_INLINE_IMAGE_BASE64_BYTES = 1024 * 1024

async function mobileImageResult(filePath, mimeType, model, resize) {
  const buffer = await fsReadFile(filePath)
  const resized = COMPACTABLE_IMAGE_MIME.has(mimeType)
    ? await resize(buffer, mimeType, {
        maxWidth: 1024,
        maxHeight: 1024,
        maxBytes: MAX_INLINE_IMAGE_BASE64_BYTES,
      })
    : null
  const rawData = buffer.toString('base64')
  const processed = resized?.data
    ? resized
    : rawData.length < MAX_INLINE_IMAGE_BASE64_BYTES
      ? { data: rawData, mimeType, wasResized: false }
      : null
  const nonVisionNote =
    model && !model.input?.includes('image')
      ? '[Current model does not support images. The image will be omitted from this request.]'
      : ''
  if (!processed) {
    return {
      content: [
        {
          type: 'text',
          text: [
            `Read image file [${mimeType}]`,
            '[Image omitted: could not be resized below the inline image size limit.]',
            nonVisionNote,
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ],
    }
  }
  const dimensionNote = processed.wasResized
    ? `[Image: original ${processed.originalWidth}x${processed.originalHeight}, displayed at ${processed.width}x${processed.height}. Multiply coordinates by ${(processed.originalWidth / processed.width).toFixed(2)} to map to original image.]`
    : ''
  return {
    content: [
      {
        type: 'text',
        text: [`Read image file [${processed.mimeType}]`, dimensionNote, nonVisionNote]
          .filter(Boolean)
          .join('\n'),
      },
      { type: 'image', data: processed.data, mimeType: processed.mimeType },
    ],
  }
}

// 覆盖内置 read：读图时用 1024px/1MB 的更激进上限压降 base64，其余行为与 Pi 内置 read 一致。
export async function createCompressedReadTool(
  cwd,
  {
    runtimeProfile = process.env.PISPER_RUNTIME_PROFILE,
    resizeImageForMobile = resizeImageInProcess,
  } = {},
) {
  const mobileProfile = String(runtimeProfile || '').startsWith('mobile-')
  const defaultTool = await createReadTool(cwd)
  if (mobileProfile) {
    return {
      ...defaultTool,
      async execute(toolCallId, args, signal, onUpdate, context) {
        if (signal?.aborted) throw new Error('Operation aborted')
        const filePath = await resolveReadPathAsync(args.path, cwd, signal)
        await fsAccess(filePath, constants.R_OK)
        const mimeType = await detectSupportedImageMimeTypeFromFile(filePath)
        if (!mimeType) {
          return defaultTool.execute(toolCallId, args, signal, onUpdate, context)
        }
        // Node Mobile 的 Worker 可能成功加载但永不回传；移动宿主直接执行同一图像核心。
        const result = await mobileImageResult(
          filePath,
          mimeType,
          context?.model,
          resizeImageForMobile,
        )
        if (signal?.aborted) throw new Error('Operation aborted')
        return result
      },
    }
  }
  const readImage = async (filePath) => {
    const buffer = await fsReadFile(filePath)
    let mimeType
    try {
      mimeType = await detectSupportedImageMimeTypeFromFile(filePath)
    } catch {
      mimeType = undefined
    }
    if (!mimeType || !COMPACTABLE_IMAGE_MIME.has(mimeType)) return buffer
    const resized = await resizeImage(buffer, mimeType, {
      maxWidth: 1024,
      maxHeight: 1024,
      maxBytes: 1024 * 1024,
    })
    if (!resized?.data || (resized.mimeType && resized.mimeType !== mimeType)) return buffer
    return Buffer.from(resized.data, 'base64')
  }
  return createReadTool(cwd, {
    operations: {
      readFile: readImage,
      access: (path) => fsAccess(path, constants.R_OK),
      detectImageMimeType: detectSupportedImageMimeTypeFromFile,
    },
  })
}

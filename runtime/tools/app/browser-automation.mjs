// 浏览器自动化工具：导航/检查/交互/截图。桌面端操作用户看得见的右侧浏览器，其他环境是隔离的无头浏览器。
import { defineTool } from '../../runtime/pi-coding-agent.mjs'
import { Type } from 'typebox'
import { BROWSER_AUTOMATION } from '../../prompts/tools/browser-automation.mjs'
import { SAVED_OUTPUT } from '../../prompts/tools/saved-output.mjs'

export const manifest = {
  id: 'browser_automation',
  name: 'Browser Control',
  category: 'browser',
  risk: 'medium',
  description: BROWSER_AUTOMATION.description,
  scope: 'Browser for the current primary Agent chat; HTTP/HTTPS only',
  capability:
    'Navigate, inspect, click, type, choose options, scroll, press keys, wait, capture screenshots, and close the browser without arbitrary JavaScript',
  source: 'app',
}

const actionSchema = Type.Union(
  ['open', 'inspect', 'click', 'type', 'scroll', 'key', 'wait', 'screenshot', 'close'].map(
    (value) => Type.Literal(value),
  ),
)

const literals = (values, options) =>
  Type.Union(
    values.map((value) => Type.Literal(value)),
    options,
  )

// 上下文里只放网页文字的开头；整页（文字加可操作元素）存进会话存档，要细节时用 saved_output 搜。
const PAGE_TEXT_CHARS = 8_000

function pageDocument(result) {
  const elements = Array.isArray(result.elements) ? result.elements : []
  return [
    `# ${result.title || result.url || 'Page'}`,
    result.url || '',
    '',
    result.text,
    ...(elements.length
      ? [
          '',
          '## Elements',
          ...elements.map((element) =>
            [element.selector, element.tag, element.role, element.text, element.href]
              .filter(Boolean)
              .join('\t'),
          ),
        ]
      : []),
  ].join('\n')
}

async function budgetPageText(result, saveToolOutput) {
  const text = typeof result?.text === 'string' ? result.text : ''
  if (text.length <= PAGE_TEXT_CHARS) return result
  const saved = saveToolOutput
    ? await saveToolOutput({
        tool: manifest.id,
        label: `${result.action || 'inspect'} ${result.url || ''}`,
        text: pageDocument(result),
      }).catch(() => null)
    : null
  return {
    ...result,
    text: text.slice(0, PAGE_TEXT_CHARS),
    textNote: saved
      ? SAVED_OUTPUT.pageText(saved.id, PAGE_TEXT_CHARS, text.length)
      : SAVED_OUTPUT.pageTextTrimmed(PAGE_TEXT_CHARS, text.length),
  }
}

export function createBrowserAutomationTool({
  cwd,
  browserSessionId,
  browserAutomationService,
  onGeneratedFile,
  saveToolOutput,
}) {
  return defineTool({
    name: manifest.id,
    label: manifest.name,
    description: manifest.description,
    promptSnippet: BROWSER_AUTOMATION.snippet,
    promptGuidelines: BROWSER_AUTOMATION.guidelines,
    parameters: Type.Object({
      action: actionSchema,
      url: Type.Optional(
        Type.String({ maxLength: 2_000, description: BROWSER_AUTOMATION.params.url }),
      ),
      selector: Type.Optional(
        Type.String({ maxLength: 500, description: BROWSER_AUTOMATION.params.selector }),
      ),
      text: Type.Optional(
        Type.String({ maxLength: 5_000, description: BROWSER_AUTOMATION.params.text }),
      ),
      submit: Type.Optional(Type.Boolean({ description: BROWSER_AUTOMATION.params.submit })),
      direction: Type.Optional(
        literals(['up', 'down', 'left', 'right'], {
          description: BROWSER_AUTOMATION.params.direction,
        }),
      ),
      amount: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 10, description: BROWSER_AUTOMATION.params.amount }),
      ),
      keys: Type.Optional(
        Type.String({ maxLength: 60, description: BROWSER_AUTOMATION.params.keys }),
      ),
      state: Type.Optional(
        literals(['visible', 'hidden'], { description: BROWSER_AUTOMATION.params.state }),
      ),
      waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 15_000 })),
      outputName: Type.Optional(
        Type.String({ maxLength: 120, description: BROWSER_AUTOMATION.params.outputName }),
      ),
      fullPage: Type.Optional(Type.Boolean({ description: BROWSER_AUTOMATION.params.fullPage })),
      width: Type.Optional(Type.Integer({ minimum: 640, maximum: 2560 })),
      height: Type.Optional(Type.Integer({ minimum: 480, maximum: 1600 })),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      if (!browserAutomationService)
        throw new Error('Browser automation service is not initialized.')
      const result = await browserAutomationService.execute(browserSessionId, params, {
        cwd,
        signal,
        onProgress: (message) => onUpdate?.({ content: [{ type: 'text', text: message }] }),
      })
      if (result?.path) {
        try {
          await onGeneratedFile?.(result)
        } catch {}
      }
      const shown = await budgetPageText(result, saveToolOutput)
      return { content: [{ type: 'text', text: JSON.stringify(shown, null, 2) }], details: shown }
    },
  })
}

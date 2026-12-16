// 工具行的“查看完整输出”：结果太大时 Runtime 整份存了档，上下文和转录里只有开头、结尾。
// 这里按存档编号读回来给用户看（最多 1MB），也能下载整份。点开才加载（不进启动包）。
import { useEffect, useState } from 'react'
import { Download, FileText, RefreshCw, X } from 'lucide-react'
import { useI18n } from '@/app/use-i18n'
import { Button } from '@/components/ui/button'
import { OrbitSpinner } from '@/components/ui/spinner'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { formatFileSize } from '@/lib/format'
import { chatApi, type SavedToolOutput } from './chat-api'

export default function SavedToolOutputDialog({
  sessionId,
  outputId,
  onClose,
}: {
  sessionId: string
  outputId: string
  onClose: () => void
}) {
  const { t } = useI18n()
  const [output, setOutput] = useState<SavedToolOutput | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [downloading, setDownloading] = useState(false)
  const [downloadFailed, setDownloadFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    setOutput(null)
    setFailed(false)
    void chatApi
      .savedToolOutput(sessionId, outputId, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setOutput(value)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [sessionId, outputId, attempt])

  const download = async () => {
    if (downloading) return
    setDownloading(true)
    setDownloadFailed(false)
    try {
      const blob = await chatApi.downloadSavedToolOutput(sessionId, outputId)
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `${outputId}.txt`
      anchor.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch {
      setDownloadFailed(true)
    } finally {
      setDownloading(false)
    }
  }

  const title = t('chat:agentRunActivity.savedOutputTitle', { id: outputId })
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="flex h-[min(680px,calc(100dvh-2rem))] w-[calc(100%-2rem)] min-w-0 max-w-[900px] flex-col overflow-hidden rounded-lg sm:max-w-[900px]"
        showCloseButton={false}
        aria-describedby={undefined}
      >
        <DialogHeader className="min-w-0 shrink-0 pr-9 text-left">
          <DialogTitle className="truncate text-sm leading-5">{title}</DialogTitle>
          <DialogDescription
            className="truncate text-xs"
            title={output ? [output.tool, output.label].filter(Boolean).join(': ') : undefined}
          >
            {output
              ? t('chat:agentRunActivity.savedOutputMeta', {
                  tool: [output.tool, output.label].filter(Boolean).join(': '),
                  lines: output.lines,
                  size: formatFileSize(output.bytes),
                })
              : ' '}
          </DialogDescription>
        </DialogHeader>
        <DialogClose asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="absolute right-3 top-3"
            aria-label={t('chat:chatMessage.closePreview')}
            title={t('chat:chatMessage.closePreview')}
          >
            <X size={16} />
          </Button>
        </DialogClose>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {failed ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <FileText size={32} className="text-muted-foreground" aria-hidden="true" />
              <p role="alert" className="max-w-[420px] text-sm text-muted-foreground">
                {t('chat:agentRunActivity.savedOutputUnavailable')}
              </p>
              <Button
                type="button"
                variant="outline"
                onClick={() => setAttempt((value) => value + 1)}
              >
                <RefreshCw size={14} />
                {t('chat:chatMessage.filePreviewRetry')}
              </Button>
            </div>
          ) : output ? (
            <pre className="m-0 min-h-0 flex-1 overflow-auto rounded-md border border-stroke-soft bg-code p-3 font-mono text-[12px] leading-[1.65] whitespace-pre-wrap text-content-soft [overflow-wrap:anywhere]">
              {output.text}
            </pre>
          ) : (
            <div
              role="status"
              className="flex flex-1 items-center justify-center gap-2 text-muted-foreground"
            >
              <OrbitSpinner className="size-4" />
              {t('chat:chatMessage.filePreviewLoading')}
            </div>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t pt-3">
          {(output?.partial || output?.truncated || downloadFailed) && (
            <p
              role="status"
              className={`mr-auto text-xs ${downloadFailed ? 'text-destructive' : 'text-muted-foreground'}`}
            >
              {downloadFailed
                ? t('chat:agentRunActivity.savedOutputDownloadFailed')
                : t('chat:chatMessage.filePreviewTruncated')}
            </p>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={!output || downloading}
            onClick={() => void download()}
          >
            {downloading ? <OrbitSpinner className="size-3.5" /> : <Download size={14} />}
            {t('chat:chatMessage.fileActionDownload')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// 工具行里的“查看完整输出”：点开才加载弹窗并读存档，弹窗不进启动包。
import { lazy, Suspense, useState } from 'react'
import { FileText } from 'lucide-react'
import { useI18n } from '@/app/use-i18n'
import { Button } from '@/components/ui/button'

const SavedToolOutputDialog = lazy(() => import('./SavedToolOutputDialog'))

export function SavedToolOutputLink({
  sessionId,
  outputId,
}: {
  sessionId: string
  outputId: string
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        type="button"
        variant="link"
        size="xs"
        className="self-start"
        onClick={() => setOpen(true)}
      >
        <FileText size={13} aria-hidden="true" />
        {t('chat:agentRunActivity.savedOutputView')}
      </Button>
      {open && (
        <Suspense fallback={null}>
          <SavedToolOutputDialog
            sessionId={sessionId}
            outputId={outputId}
            onClose={() => setOpen(false)}
          />
        </Suspense>
      )}
    </>
  )
}

import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useI18n } from '@/app/use-i18n'
import { Trash2 } from 'lucide-react'
import { FeatureAlert } from '@/components/app/FeaturePage'
import { Button } from '@/components/ui/button'
import { InlineEmptyState } from '@/components/app/PageState'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { listSessionTrash, restoreCatalogSessions } from './session-organization-api'
import { announceSessionsUpdated } from './events'

export function SessionTrashDialog({ onRestored }: { onRestored: () => void }) {
  const { t, language } = useI18n()
  const titleRef = useRef<HTMLHeadingElement>(null)
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState('')
  const [error, setError] = useState('')
  const trash = useQuery({
    queryKey: ['session-trash'],
    queryFn: listSessionTrash,
    enabled: open,
    staleTime: 0,
    refetchOnMount: 'always',
  })
  async function restore(id: string) {
    if (saving) return
    setSaving(id)
    setError('')
    try {
      await restoreCatalogSessions([id])
      announceSessionsUpdated()
      onRestored()
      await trash.refetch()
      titleRef.current?.focus()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setSaving('')
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value)
        setError('')
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" className="max-[650px]:min-h-11">
          <Trash2 />
          {t('chat:trash.title')}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[80dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle ref={titleRef} tabIndex={-1}>
            {t('chat:trash.title')}
          </DialogTitle>
          <DialogDescription>{t('chat:trash.retention')}</DialogDescription>
        </DialogHeader>
        {error && <FeatureAlert>{error}</FeatureAlert>}
        {trash.isError ? (
          <FeatureAlert>
            {trash.error.message}{' '}
            <Button
              variant="outline"
              className="max-[650px]:min-h-11"
              onClick={() => void trash.refetch()}
            >
              {t('board:sidebar.retry')}
            </Button>
          </FeatureAlert>
        ) : !trash.data ? (
          <p role="status">{t('common:pageTemplate.loading')}</p>
        ) : !trash.data.sessions.length ? (
          <InlineEmptyState compact title={t('chat:trash.empty')} />
        ) : (
          <ul className="divide-y divide-stroke">
            {trash.data.sessions.map((row) => (
              <li key={row.id} className="flex min-w-0 items-center justify-between gap-3 py-2">
                <div className="min-w-0">
                  <strong className="block truncate" title={row.name}>
                    {row.name || t('chat:chatHistoryPage.untitledChat')}
                  </strong>
                  <span className="block truncate text-xs text-content-muted" title={row.cwd}>
                    {row.cwd}
                  </span>
                  <span className="text-xs text-content-muted">
                    {t('chat:trash.expires', {
                      date: new Date(row.expiresAt).toLocaleString(language),
                    })}
                  </span>
                </div>
                <Button
                  variant="outline"
                  className="shrink-0 max-[650px]:min-h-11"
                  aria-label={t('chat:trash.restoreNamed', {
                    name: row.name || t('chat:chatHistoryPage.untitledChat'),
                  })}
                  disabled={Boolean(saving)}
                  onClick={() => void restore(row.id)}
                >
                  {t('chat:trash.restore')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  )
}

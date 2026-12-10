import './provider-messages'
// 设置 › 模型（方向 A，效果图 desktop-settings-light.png、样稿 settings.html）：页标题下面是默认值三行
// （默认模型、思考强度、可用工具，选中即保存），然后是“提供方”分区（订阅与 API 密钥，原位展开编辑），
// 最后是统一的“高级设置”分区（子代理、权限规则、视觉模型）。
import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { ChevronDown } from 'lucide-react'
import { useI18n } from '@/app/use-i18n'
import { pageStateStorage } from '@/lib/page-state-storage'
import { usePagePrimaryAction } from '@/hooks/usePagePrimaryAction'
import { Button } from '@/components/ui/button'
import { ProviderWorkbench } from './ProviderWorkbench'
import { ProviderConfigModal } from './ProviderDialogs'
import { ProviderOAuthDialog } from './ProviderOAuthDialog'
import { QuickSetupWizard } from './QuickSetupWizard'
import { ModelDefaultsSettings } from './ModelDefaultsSettings'
import { SubagentSettings } from './SubagentSettings'
import { PermissionRulesSettings } from './PermissionRulesSettings'
import { useProvidersConfig } from './useProvidersConfig'
import { VisualGenerationSettings } from './VisualGenerationSettings'
import type { Notify } from '@/app/route-context'
import type { ConfirmDialogOptions } from '@/hooks/useAppDialog'
import type { ProviderConfig, ProviderType } from './config-types'

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'

import { FeatureAlert, FeatureSection } from '@/components/app/FeaturePage'
import { PageState } from '@/components/app/PageState'

// 连接管理区展开状态持久化：用户显式展开后记住选择，否则保持折叠。
const MANAGE_CONNECTIONS_STORAGE_KEY = 'pisper.config.manageConnectionsOpen'

function storedManageOpen(): boolean | null {
  const stored = pageStateStorage.getItem(MANAGE_CONNECTIONS_STORAGE_KEY)
  return stored === '1' ? true : stored === '0' ? false : null
}

type ModelsSettingsProps = {
  defaultAdvancedExpanded?: boolean
  navigationKey?: number
  notify: Notify
  registerPrimaryAction: (action: () => void) => () => void
  requestConfirm: (options?: ConfirmDialogOptions) => Promise<boolean>
}

// 向导打开参数：对话/视觉共用三步连接配置，不再从预设 Provider 开始。
type WizardTarget = {
  providerId?: string
  providerType?: ProviderType
}

export function ModelsSettings({
  defaultAdvancedExpanded = false,
  navigationKey,
  notify,
  registerPrimaryAction,
  requestConfirm,
}: ModelsSettingsProps) {
  const { t } = useI18n()
  const location = useLocation()
  const oauthRequested = new URLSearchParams(location.search).get('oauth') === '1'
  const [selectedProviderId, setSelectedProviderId] = useState('')
  const [wizard, setWizard] = useState<WizardTarget | null>(null)
  const [oauthDialog, setOauthDialog] = useState<{ open: boolean; providerId?: string } | null>(
    () => (oauthRequested ? { open: true } : null),
  )
  const [cloningProvider, setCloningProvider] = useState<ProviderConfig | null>(null)
  const [manageOpen, setManageOpen] = useState<boolean | null>(() =>
    defaultAdvancedExpanded ? true : storedManageOpen(),
  )
  useEffect(() => {
    if (oauthRequested) setOauthDialog({ open: true })
  }, [oauthRequested])
  useEffect(() => {
    if (defaultAdvancedExpanded) setManageOpen(true)
  }, [defaultAdvancedExpanded, navigationKey])
  const settings = useProvidersConfig({ notify, requestConfirm, t })
  const { config } = settings
  // 新增连接统一进入快速设置，协议与模型选项按步骤呈现。
  usePagePrimaryAction(registerPrimaryAction, () => setWizard({ providerType: 'chat' }))

  if (!config) {
    return settings.error && !settings.loading ? (
      <PageState
        kind="error"
        title={t('config:providerWorkbench.loadFailed')}
        description={settings.error}
        action={
          <Button
            variant="secondary"
            className="max-[650px]:h-11"
            onClick={() => void settings.reload()}
          >
            {t('common:pageTemplate.retry')}
          </Button>
        }
      />
    ) : (
      <PageState
        kind="loading"
        title={t('config:configPage.loadingModelCatalog')}
        description={t('config:configPage.readingProvidersAndAuthenticationStatus')}
      />
    )
  }

  const manageOpenEffective = manageOpen ?? false
  const setManageOpenPersisted = (open: boolean) => {
    setManageOpen(open)
    pageStateStorage.setItem(MANAGE_CONNECTIONS_STORAGE_KEY, open ? '1' : '0')
  }
  // 克隆需要保留来源连接的模型定义，继续复用完整连接弹窗。
  const openProviderClonerFor = (provider: ProviderConfig) => setCloningProvider(provider)

  return (
    <>
      <ModelDefaultsSettings
        config={config}
        notify={notify}
        busy={Boolean(settings.settingDefault || settings.toggling)}
        onConfigChanged={settings.applyConfig}
        onSetDefaultModel={settings.setDefaultChatModel}
      />
      <ProviderWorkbench
        config={config}
        selectedProviderId={selectedProviderId}
        onSelectProvider={setSelectedProviderId}
        toggling={settings.toggling}
        settingDefault={settings.settingDefault}
        settingModel={settings.settingModel}
        onSave={(data) => {
          settings.applyConfig(data)
          notify(t('config:configPage.providerConnectionUpdated'))
        }}
        onClone={openProviderClonerFor}
        onDelete={settings.deleteProvider}
        deletingModel={settings.deletingModel}
        loggingOut={settings.loggingOut}
        onDeleteModel={settings.deleteModel}
        onToggle={settings.toggleProvider}
        onSetDefault={settings.setDefaultProvider}
        onSetDefaultModel={settings.setProviderDefaultModel}
        onAddConnection={() => setWizard({ providerType: 'chat' })}
        onOpenOAuth={(providerId) => setOauthDialog({ open: true, providerId })}
        onLogoutOAuth={settings.logoutOAuth}
      />
      {settings.error && <FeatureAlert>{settings.error}</FeatureAlert>}
      {/* 高级设置统一收拢在一个分区里：子代理、权限规则、本地导入与视觉模型共用同一条细线节奏。 */}
      <FeatureSection title={t('providers:settings.advancedSection')} data-config-advanced>
        <SubagentSettings
          config={config}
          notify={notify}
          busy={Boolean(settings.settingDefault || settings.toggling)}
          onConfigChanged={settings.applyConfig}
        />
        <PermissionRulesSettings notify={notify} />
        <Collapsible
          open={manageOpenEffective}
          onOpenChange={setManageOpenPersisted}
          data-config-card="models-advanced"
        >
          <CollapsibleTrigger asChild>
            <button
              type="button"
              // 与上面的“子代理”“权限规则”对齐同一行高与细线收尾。
              className="group flex min-h-11 w-full cursor-pointer items-center gap-2 border-0 border-b border-stroke bg-transparent py-2.5 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
            >
              <span className="shrink-0 text-sm font-medium text-content">
                {t('providers:settings.visualModelsSection')}
              </span>
              <span className="min-w-0 truncate text-xs text-content-muted">
                {t('providers:settings.visualModelsHint')}
              </span>
              <ChevronDown
                size={16}
                aria-hidden="true"
                className="ml-auto shrink-0 text-content-muted transition-transform group-data-[state=open]:rotate-180"
              />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent id="model-connection-management" className="pb-2">
            <VisualGenerationSettings
              config={config}
              notify={notify}
              toggling={settings.toggling}
              onToggleProvider={settings.toggleProvider}
              onCloneProvider={openProviderClonerFor}
              onDeleteProvider={settings.deleteProvider}
              onQuickSetup={() => setWizard({ providerType: 'visual' })}
              onEditVisualProvider={(providerId) => {
                const provider = config.providers.find((item) => item.id === providerId)
                if (provider) {
                  setSelectedProviderId(provider.id)
                  // 展开的提供方行在下一帧才渲染，等它出现再滚过去。
                  requestAnimationFrame(() =>
                    document
                      .querySelector(`[data-provider-row="${CSS.escape(provider.id)}"]`)
                      ?.scrollIntoView({ block: 'start', behavior: 'smooth' }),
                  )
                }
              }}
            />
          </CollapsibleContent>
        </Collapsible>
      </FeatureSection>
      <ProviderOAuthDialog
        open={Boolean(oauthDialog?.open)}
        initialProviderId={oauthDialog?.providerId}
        onClose={() => setOauthDialog(null)}
        onConnected={(data, providerId) => {
          settings.applyConfig(data)
          setSelectedProviderId(providerId)
          const connected = data.providers.find((item) => item.id === providerId)
          notify(
            t('providers:oauth.connectedToast', {
              name: connected?.name || providerId,
            }),
          )
          setOauthDialog(null)
        }}
      />
      {wizard && (
        <QuickSetupWizard
          config={config}
          providerType={wizard.providerType || 'chat'}
          initialProviderId={wizard.providerId}
          onConfigChanged={(data) => {
            settings.applyConfig(data)
            if (data.createdProviderId) setSelectedProviderId(data.createdProviderId)
          }}
          onClose={() => setWizard(null)}
          onCompleted={(data) => {
            settings.applyConfig(data)
            if (data.createdProviderId) setSelectedProviderId(data.createdProviderId)
            notify(t('config:configPage.setupComplete'))
            setWizard(null)
          }}
        />
      )}
      {cloningProvider && (
        <ProviderConfigModal
          initialProviderType={cloningProvider.type}
          cloneProvider={cloningProvider}
          onClose={() => setCloningProvider(null)}
          onCreated={(data) => {
            settings.applyConfig(data)
            if (data.createdProviderId) setSelectedProviderId(data.createdProviderId)
            notify(t('config:configPage.providerConnectionCreated'))
            setCloningProvider(null)
          }}
        />
      )}
    </>
  )
}

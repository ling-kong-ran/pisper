// Provider 配置页数据 hook：加载配置 + 后台刷新模型目录，
// 提供启停/删除/配置更新等操作。页面不再维护 Provider 编辑草稿——
// 连接/模型走独立配置 API；工作台持有短期草稿，hook 管理已提交快照。
import { useCallback, useEffect, useRef, useState } from 'react'
import { invalidateStartupQuery, queryClient, startupQueryOptions } from '@/lib/startup-queries'
import { apiJson } from '@/lib/api'
import { providerApi } from './provider-api'
import type { Notify } from '@/app/route-context'
import type { ConfirmDialogOptions } from '@/hooks/useAppDialog'
import type { ConfigData, ProviderConfig, ProviderModel, Translate } from './config-types'

// 归一化异常为文案（配置页共用）。
function errorMessage(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught)
}

type UseProvidersConfigOptions = {
  notify: Notify
  requestConfirm: (options?: ConfirmDialogOptions) => Promise<boolean>
  t: Translate
}

export function useProvidersConfig({ notify, requestConfirm, t }: UseProvidersConfigOptions) {
  const [config, setConfig] = useState<ConfigData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [toggling, setToggling] = useState('')
  const [settingDefault, setSettingDefault] = useState('')
  const [settingModel, setSettingModel] = useState('')
  const [deletingModel, setDeletingModel] = useState('')
  const [loggingOut, setLoggingOut] = useState('')
  const configRevision = useRef(0)
  const mounted = useRef(false)

  // 首次加载配置，随后后台刷新各 Provider 的模型目录（结果回来后更新视图）。
  useEffect(() => {
    let active = true
    mounted.current = true
    const revision = configRevision.current
    apiJson<ConfigData>('/api/config')
      .then((data) => {
        if (!active) return undefined
        if (configRevision.current === revision) setConfig(data)
        setLoading(false)
        return apiJson<{ config?: ConfigData }>('/api/providers/models/refresh', {
          method: 'POST',
          body: '{}',
        })
      })
      .then((result) => {
        if (!active || configRevision.current !== revision || !result?.config) return
        setConfig(result.config)
      })
      .catch((caught: unknown) => {
        if (!active || configRevision.current !== revision) return
        setError(errorMessage(caught))
        setLoading(false)
      })
    return () => {
      active = false
      mounted.current = false
      configRevision.current += 1
    }
  }, [])

  // 配置更新统一入口：向导完成、视觉模型增删、策略保存后整份回写。
  const applyConfig = useCallback((data: ConfigData) => {
    // A delayed catalog response predates this explicit save and must not undo it.
    configRevision.current += 1
    queryClient.setQueryData(startupQueryOptions('config').queryKey, data)
    void invalidateStartupQuery('config')
    setConfig(data)
    setLoading(false)
    setError('')
  }, [])

  // 自动接入响应可能早于刚保存的连接；重新读取而不是应用过期快照。
  const refreshConfig = useCallback(async () => {
    const revision = configRevision.current
    const data = await apiJson<ConfigData>('/api/config')
    if (mounted.current && configRevision.current === revision) applyConfig(data)
  }, [applyConfig])

  const toggleProvider = useCallback(
    async (provider: ProviderConfig, enabled: boolean) => {
      setToggling(provider.id)
      setError('')
      try {
        const updated = await apiJson<ConfigData>(
          `/api/providers/${encodeURIComponent(provider.id)}/enabled`,
          { method: 'PUT', body: JSON.stringify({ enabled }) },
        )
        applyConfig(updated)
        notify(
          t('config:configPage.nameState', {
            name: provider.name,
            state: enabled ? t('config:configPage.enabled') : t('config:configPage.disabled'),
          }),
        )
      } catch (caught) {
        setError(errorMessage(caught))
      } finally {
        setToggling('')
      }
    },
    [applyConfig, notify, t],
  )

  const setDefaultProvider = useCallback(
    async (provider: ProviderConfig) => {
      setSettingDefault(provider.id)
      setError('')
      try {
        const updated = await apiJson<ConfigData>('/api/config', {
          method: 'PUT',
          body: JSON.stringify({ provider: provider.id, setAsDefault: true }),
        })
        applyConfig(updated)
        notify(t('config:configPage.defaultProviderUpdated', { name: provider.name }))
      } catch (caught) {
        setError(errorMessage(caught))
      } finally {
        setSettingDefault('')
      }
    },
    [applyConfig, notify, t],
  )

  const setProviderDefaultModel = useCallback(
    async (provider: ProviderConfig, model: string) => {
      setSettingModel(provider.id)
      setError('')
      try {
        const updated = await apiJson<ConfigData>('/api/config', {
          method: 'PUT',
          body: JSON.stringify({ provider: provider.id, model, setAsDefault: false }),
        })
        applyConfig(updated)
        notify(t('config:configPage.providerConnectionUpdated'))
      } catch (caught) {
        setError(errorMessage(caught))
      } finally {
        setSettingModel('')
      }
    },
    [applyConfig, notify, t],
  )

  // 设置 › 模型的“默认模型”一行：跨提供方选一个对话模型作为新会话默认值。
  // 先写该提供方的默认模型，再（如果换了提供方）把它设为默认提供方——沿用两个已有接口，不新增协议字段。
  const setDefaultChatModel = useCallback(
    async (provider: ProviderConfig, model: string) => {
      setSettingDefault(provider.id)
      setError('')
      try {
        let updated = await apiJson<ConfigData>('/api/config', {
          method: 'PUT',
          body: JSON.stringify({ provider: provider.id, model, setAsDefault: false }),
        })
        if ((updated.defaultProvider || updated.provider) !== provider.id)
          updated = await apiJson<ConfigData>('/api/config', {
            method: 'PUT',
            body: JSON.stringify({ provider: provider.id, setAsDefault: true }),
          })
        applyConfig(updated)
        notify(t('config:configPage.defaultProviderUpdated', { name: provider.name }))
      } catch (caught) {
        setError(errorMessage(caught))
      } finally {
        setSettingDefault('')
      }
    },
    [applyConfig, notify, t],
  )

  // 首次读取失败后的“重新读取”：错误态写明原因并给重试（规格 1.5 诚实降级）。
  const reload = useCallback(async () => {
    setLoading(true)
    setError('')
    const revision = configRevision.current
    try {
      const data = await apiJson<ConfigData>('/api/config')
      if (mounted.current && configRevision.current === revision) applyConfig(data)
    } catch (caught) {
      if (mounted.current) setError(errorMessage(caught))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [applyConfig])

  const deleteModel = useCallback(
    async (provider: ProviderConfig, model: ProviderModel) => {
      const approved = await requestConfirm({
        title: t('providers:modelEditor.delete'),
        message: t('providers:modelEditor.deleteConfirmation', { name: model.name || model.id }),
        confirmLabel: t('config:configPage.delete'),
      })
      if (!approved) return
      setDeletingModel(`${provider.id}/${model.id}`)
      setError('')
      try {
        applyConfig(await providerApi.deleteModel(provider.id, model.id))
        notify(t('providers:modelEditor.deleted'))
      } catch (caught) {
        setError(errorMessage(caught))
      } finally {
        setDeletingModel('')
      }
    },
    [applyConfig, notify, requestConfirm, t],
  )

  const deleteProvider = useCallback(
    async (provider: ProviderConfig) => {
      const approved = await requestConfirm({
        title: t('config:configPage.deleteProviderConnection'),
        message: t(
          'config:configPage.deleteNameItsModelSettingsAndAuthenticationDetailsWillAlsoBeRemoved',
          { name: provider.name },
        ),
        confirmLabel: t('config:configPage.delete'),
      })
      if (!approved) return
      setError('')
      try {
        const updated = await apiJson<ConfigData>(
          `/api/providers/${encodeURIComponent(provider.id)}`,
          { method: 'DELETE' },
        )
        applyConfig(updated)
        notify(t('config:configPage.providerConnectionDeleted'))
      } catch (caught) {
        setError(errorMessage(caught))
      }
    },
    [applyConfig, notify, requestConfirm, t],
  )

  const logoutOAuth = useCallback(
    async (provider: ProviderConfig) => {
      const approved = await requestConfirm({
        title: t('providers:oauth.logoutTitle'),
        message: t('providers:oauth.logoutConfirmation', { name: provider.name }),
        confirmLabel: t('providers:oauth.logout'),
      })
      if (!approved) return
      setLoggingOut(provider.id)
      setError('')
      try {
        applyConfig(await providerApi.logoutOAuth(provider.id))
        notify(t('providers:oauth.loggedOut', { name: provider.name }))
      } catch (caught) {
        setError(errorMessage(caught))
      } finally {
        setLoggingOut('')
      }
    },
    [applyConfig, notify, requestConfirm, t],
  )

  return {
    config,
    loading,
    error,
    toggling,
    settingDefault,
    settingModel,
    deletingModel,
    loggingOut,
    applyConfig,
    refreshConfig,
    setDefaultProvider,
    setDefaultChatModel,
    setProviderDefaultModel,
    reload,
    toggleProvider,
    deleteProvider,
    deleteModel,
    logoutOAuth,
  }
}

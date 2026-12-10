// 配置与设置路由：Provider/模型配置、压缩/记忆偏好、通知设置等。
import { errorPayload, pisperError } from '../../../shared/errors.mjs'
import { errorBody } from '../response.mjs'

const notificationChannels = ['feishu', 'weixin', 'qq', 'telegram', 'browser']

function notificationText(value, fallback, maxLength) {
  return (
    String(value || '')
      .trim()
      .slice(0, maxLength) || fallback
  )
}

// 旧设置没有渠道级字段时保持原先行为；新设置同时尊重事件和 browser 偏好。
function systemNotificationEnabled(settings, event) {
  const template = settings.templates?.find((item) => item.id === event)
  return (
    settings.browser?.enabled === true &&
    template?.enabled !== false &&
    template?.channels?.browser?.enabled !== false
  )
}

export const configSettingsRoutes = [
  {
    method: 'GET',
    path: '/api/settings/speech',
    async handler({ services, json }) {
      if (!services.speechTerms) throw pisperError('unsupported', 'speech', 'speech terms')
      json(200, await services.speechTerms.getSettings())
    },
  },
  {
    method: 'PATCH',
    path: '/api/settings/speech',
    async handler({ services, body, json }) {
      if (!services.speechTerms) throw pisperError('unsupported', 'speech', 'speech terms')
      json(200, await services.speechTerms.updateSettings(await body()))
    },
  },
  {
    method: 'GET',
    path: '/api/config',
    async handler({ runtime, json }) {
      json(200, await runtime.getConfig())
    },
  },
  {
    method: 'PUT',
    path: '/api/config',
    async handler({ runtime, body, json }) {
      json(200, await runtime.saveConfig(await body()))
    },
  },
  {
    method: 'GET',
    path: '/api/permission-rules',
    async handler({ runtime, json }) {
      json(200, await runtime.listPermissionRules())
    },
  },
  {
    method: 'POST',
    path: '/api/permission-rules',
    async handler({ runtime, body, json }) {
      json(200, await runtime.addPermissionRule(await body()))
    },
  },
  {
    method: 'DELETE',
    path: '/api/permission-rules/:ruleId',
    async handler({ runtime, params, json }) {
      json(200, await runtime.removePermissionRule(params.ruleId))
    },
  },
  {
    method: 'PUT',
    path: '/api/config/fallback-models',
    async handler({ runtime, body, json }) {
      json(200, await runtime.setFallbackModels(await body()))
    },
  },
  {
    method: 'PUT',
    path: '/api/config/subagent-model-tiers',
    async handler({ runtime, body, json }) {
      json(200, await runtime.setSubagentModelTiers(await body()))
    },
  },
  {
    method: 'PUT',
    path: '/api/config/auxiliary-model',
    async handler({ runtime, body, json }) {
      json(200, await runtime.setAuxiliaryModel(await body()))
    },
  },
  {
    method: 'GET',
    path: '/api/agent-profiles',
    async handler({ runtime, url, json }) {
      json(
        200,
        await runtime.listAgentProfiles({
          sessionId: url.searchParams.get('sessionId') || '',
          cwd: url.searchParams.get('cwd') || '',
        }),
      )
    },
  },
  {
    method: 'GET',
    path: '/api/providers/export',
    async handler({ runtime, json }) {
      json(200, await runtime.exportProviderConfig())
    },
  },
  {
    method: 'POST',
    path: '/api/providers/import',
    async handler({ runtime, body, json }) {
      json(200, await runtime.importProviderConfig(await body()))
    },
  },
  {
    method: 'GET',
    path: '/api/settings/chat-dock-layout',
    async handler({ runtime, json }) {
      json(200, await runtime.getChatDockLayout())
    },
  },
  {
    method: 'PUT',
    path: '/api/settings/chat-dock-layout',
    async handler({ runtime, body, json }) {
      json(200, await runtime.saveChatDockLayout(await body()))
    },
  },
  {
    method: 'GET',
    path: '/api/settings/compaction',
    handler({ runtime, json }) {
      json(200, runtime.getCompactionPreference())
    },
  },
  {
    method: 'PATCH',
    path: '/api/settings/compaction',
    async handler({ runtime, body, json }) {
      json(200, await runtime.updateCompactionPreference(await body()))
    },
  },
  {
    method: 'GET',
    path: '/api/settings/beta-features',
    handler({ runtime, json }) {
      json(200, runtime.getBetaFeatures())
    },
  },
  {
    method: 'PATCH',
    path: '/api/settings/beta-features',
    async handler({ runtime, body, json }) {
      json(200, await runtime.updateBetaFeatures(await body()))
    },
  },
  {
    method: 'GET',
    path: '/api/settings/memory',
    handler({ runtime, json }) {
      json(200, runtime.getMemoryPreference())
    },
  },
  {
    method: 'PATCH',
    path: '/api/settings/memory',
    async handler({ runtime, body, json }) {
      json(200, await runtime.updateMemoryPreference(await body()))
    },
  },
  {
    method: 'GET',
    path: '/api/settings/notifications',
    async handler({ runtime, json }) {
      json(200, await runtime.getNotificationSettings())
    },
  },
  {
    method: 'PATCH',
    path: '/api/settings/notifications/browser',
    async handler({ runtime, body, json }) {
      json(200, await runtime.updateBrowserNotifications(await body()))
    },
  },
  {
    method: 'GET',
    path: '/api/settings/notifications/browser/events',
    async handler({ runtime, url, json }) {
      json(200, await runtime.getBrowserNotificationEvents(url.searchParams.get('after') || ''))
    },
  },
  {
    method: 'POST',
    path: '/api/settings/notifications/chat-completed',
    async handler({ runtime, body, json }) {
      const input = await body()
      const settings = await runtime.getNotificationSettings()
      let channelError = ''
      try {
        await runtime.notifyChannels(
          'chat.completed',
          {
            chat: {
              title: notificationText(input.title, 'Pisper conversation', 160),
              summary: notificationText(input.summary, 'The Agent has finished responding.', 1_000),
              model: notificationText(input.model, 'unknown', 160),
            },
          },
          { platforms: ['feishu', 'weixin', 'qq', 'telegram'] },
        )
      } catch (error) {
        channelError = error instanceof Error ? error.message : String(error)
      }
      json(202, {
        accepted: true,
        systemNotificationEnabled: systemNotificationEnabled(settings, 'chat.completed'),
        channelError,
      })
    },
  },
  {
    method: 'POST',
    path: '/api/settings/notifications/chat-waiting',
    async handler({ runtime, body, json }) {
      const input = await body()
      const title = notificationText(input.title, 'Pisper conversation', 160)
      const settings = await runtime.getNotificationSettings()
      let channelError = ''
      try {
        await runtime.notifyChannels(
          'chat.waiting',
          {
            chat: {
              title,
              tool: notificationText(input.tool, 'Agent action', 160),
              reason: notificationText(input.reason, 'Your confirmation is required.', 1_000),
              model: notificationText(input.model, 'unknown', 160),
            },
          },
          { platforms: ['feishu', 'weixin', 'qq', 'telegram'] },
        )
      } catch (error) {
        channelError = error instanceof Error ? error.message : String(error)
      }
      json(202, {
        accepted: true,
        systemNotificationEnabled: systemNotificationEnabled(settings, 'chat.waiting'),
        channelError,
      })
    },
  },
  {
    method: 'POST',
    path: '/api/settings/notifications/templates/:templateId/:channel/test',
    where: { channel: notificationChannels },
    async handler({ runtime, params, json }) {
      json(200, await runtime.testNotificationTemplate(params.templateId, params.channel))
    },
  },
  {
    method: 'PUT',
    path: '/api/settings/notifications/templates/:templateId/:channel',
    where: { channel: notificationChannels },
    async handler({ runtime, params, body, json }) {
      const input = await body()
      if (
        Object.hasOwn(input || {}, 'channelEnabled') &&
        typeof input.channelEnabled !== 'boolean'
      ) {
        json(400, {
          error: 'channelEnabled must be a boolean.',
          code: 'INVALID_NOTIFICATION_CHANNEL_ENABLED',
        })
        return
      }
      json(200, await runtime.saveNotificationTemplate(params.templateId, params.channel, input))
    },
  },
  {
    method: 'GET',
    path: '/api/visual/models',
    async handler({ runtime, json }) {
      json(200, await runtime.getVisualModelStatus())
    },
  },
  {
    method: 'PUT',
    path: '/api/visual/models/:kind',
    where: { kind: ['image', 'video'] },
    async handler({ runtime, params, body, json }) {
      const input = await body()
      json(200, await runtime.setVisualModel(params.kind, input?.model))
    },
  },
  {
    method: 'POST',
    path: '/api/visual/test',
    async handler({ runtime, json }) {
      json(200, await runtime.testVisualGeneration())
    },
  },
  {
    method: 'POST',
    path: '/api/providers',
    async handler({ runtime, body, json }) {
      json(201, await runtime.createProvider(await body()))
    },
  },
  {
    method: 'POST',
    path: '/api/providers/:providerId/clone',
    async handler({ runtime, params, body, json }) {
      json(201, await runtime.cloneProvider(params.providerId, await body()))
    },
  },
  {
    method: 'POST',
    path: '/api/providers/models/refresh',
    async handler({ runtime, json }) {
      json(200, await runtime.refreshProviderModels())
    },
  },
  {
    method: 'PUT',
    path: '/api/providers/:providerId/connection',
    async handler({ runtime, params, body, json }) {
      json(200, await runtime.setProviderConnection(params.providerId, await body()))
    },
  },
  {
    method: 'PUT',
    path: '/api/providers/:providerId/api-key',
    async handler({ runtime, params, body, json }) {
      json(200, await runtime.setProviderApiKey(params.providerId, await body()))
    },
  },
  {
    method: 'PUT',
    path: '/api/providers/:providerId/enabled',
    async handler({ runtime, params, body, json }) {
      const input = await body()
      json(200, await runtime.setProviderEnabled(params.providerId, Boolean(input.enabled)))
    },
  },
  {
    method: 'PUT',
    path: '/api/providers/:providerId/models/options',
    async handler({ runtime, params, body, json }) {
      json(200, await runtime.setProviderModelOptions(params.providerId, await body()))
    },
  },
  {
    method: 'POST',
    path: '/api/providers/:providerId/models',
    async handler({ runtime, params, body, json }) {
      json(201, await runtime.addProviderModel(params.providerId, await body()))
    },
  },
  {
    method: 'DELETE',
    path: '/api/providers/:providerId/models',
    async handler({ runtime, params, body, json }) {
      const input = await body()
      try {
        json(200, await runtime.deleteProviderModel(params.providerId, input?.modelId))
      } catch (error) {
        const status = {
          INVALID_PROVIDER_MODEL: 400,
          PROVIDER_NOT_FOUND: 404,
          PROVIDER_MODEL_NOT_FOUND: 404,
        }[error?.code]
        if (!(error instanceof Error) || typeof status !== 'number') throw error
        json(status, { error: error.message, code: error.code, ...errorPayload(error) })
      }
    },
  },
  {
    method: 'POST',
    path: '/api/providers/:providerId/models/discover',
    async handler({ runtime, params, body, json }) {
      json(200, await runtime.discoverProviderModels(params.providerId, await body()))
    },
  },
  {
    method: 'POST',
    path: '/api/providers/models/discover-connection',
    async handler({ runtime, body, json }) {
      json(200, await runtime.discoverConnectionModels(await body()))
    },
  },
  {
    method: 'POST',
    path: '/api/providers/:providerId/models/batch',
    async handler({ runtime, params, body, json }) {
      json(201, await runtime.addProviderModels(params.providerId, (await body()).models))
    },
  },
  {
    method: 'GET',
    path: '/api/providers/oauth/providers',
    async handler({ runtime, json }) {
      json(200, { providers: await runtime.listOAuthProviders() })
    },
  },
  {
    method: 'POST',
    path: '/api/providers/:providerId/oauth/start',
    async handler({ runtime, params, json }) {
      json(200, await runtime.startProviderOAuth(params.providerId))
    },
  },
  {
    method: 'GET',
    path: '/api/providers/oauth/sessions/:loginId',
    handler({ runtime, params, json }) {
      json(200, runtime.getProviderOAuthSession(params.loginId))
    },
  },
  {
    method: 'POST',
    path: '/api/providers/oauth/sessions/:loginId/prompt',
    async handler({ runtime, params, body, json }) {
      json(200, runtime.submitProviderOAuthPrompt(params.loginId, await body()))
    },
  },
  {
    method: 'POST',
    path: '/api/providers/oauth/sessions/:loginId/cancel',
    handler({ runtime, params, json }) {
      json(200, runtime.cancelProviderOAuth(params.loginId))
    },
  },
  {
    method: 'DELETE',
    path: '/api/providers/:providerId/oauth',
    async handler({ runtime, params, json }) {
      json(200, await runtime.logoutProviderOAuth(params.providerId))
    },
  },
  {
    method: 'DELETE',
    path: '/api/providers/:providerId',
    async handler({ runtime, params, json }) {
      const deleted = await runtime.deleteProvider(params.providerId)
      if (!deleted) json(404, errorBody(pisperError('not_found', 'provider')))
      else json(200, deleted)
    },
  },
]

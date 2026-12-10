import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  OAUTH_GRANT_POLICIES,
  ProviderOAuthService,
  computeOAuthStatus,
  isOAuthExpiredError,
  markOAuthExpired,
  readOAuthMeta,
  recordOAuthSignIn,
} from '../services/provider-oauth-service.mjs'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

test('computeOAuthStatus warns 48 hours ahead for Google AI Ultra 7-day grant', () => {
  const signedInAt = Date.UTC(2026, 11, 1, 12, 0, 0)
  const credential = { type: 'oauth', access: 'tok', refresh: 'ref', expires: signedInAt + HOUR_MS }
  const meta = {
    signedInAt,
    grantExpiresAt: signedInAt + OAUTH_GRANT_POLICIES['google-ai-ultra'].grantTtlMs,
  }

  // 第 3 天：状态正常
  const healthy = computeOAuthStatus('google-ai-ultra', credential, meta, {
    now: signedInAt + 3 * DAY_MS,
  })
  assert.equal(healthy?.status, 'valid')

  // 剩余 36 小时（小于 48 小时提前预警窗口）：提前进入 expiring_soon
  const expiringSoon = computeOAuthStatus('google-ai-ultra', credential, meta, {
    now: signedInAt + 7 * DAY_MS - 36 * HOUR_MS,
  })
  assert.equal(expiringSoon?.status, 'expiring_soon')
  assert.equal(expiringSoon?.remainingMs, 36 * HOUR_MS)

  // 第 7 天之后：expired
  const expired = computeOAuthStatus('google-ai-ultra', credential, meta, {
    now: signedInAt + 7 * DAY_MS + 1000,
  })
  assert.equal(expired?.status, 'expired')
  assert.equal(expired?.remainingMs, 0)
})

test('computeOAuthStatus marks expired immediately when invalidatedAt is set', () => {
  const signedInAt = Date.UTC(2026, 11, 1, 12, 0, 0)
  const credential = { type: 'oauth', access: 'tok', refresh: 'ref', expires: signedInAt + HOUR_MS }
  const status = computeOAuthStatus(
    'google-ai-ultra',
    credential,
    {
      signedInAt,
      grantExpiresAt: signedInAt + 7 * DAY_MS,
      invalidatedAt: signedInAt + HOUR_MS,
      invalidatedReason: 'invalid_grant',
    },
    { now: signedInAt + 2 * HOUR_MS },
  )
  assert.equal(status?.status, 'expired')
  assert.equal(status?.reason, 'invalid_grant')
})

test('isOAuthExpiredError matches Google invalid_grant and Pi SIGN_IN_AGAIN messages', () => {
  assert.equal(
    isOAuthExpiredError(
      new Error(
        'Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.',
      ),
    ),
    true,
  )
  assert.equal(isOAuthExpiredError('Google token refresh failed: invalid_grant'), true)
  assert.equal(isOAuthExpiredError('Rate limit exceeded'), false)
})

test('ProviderOAuthService handles auth_url + manual callback submission and records grant TTL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pisper-oauth-test-'))
  try {
    const appConfigPath = join(dir, 'pisper.json')
    const nowValue = Date.UTC(2026, 11, 10, 10, 0, 0)
    let loggedOut = ''
    const fakeRuntime = {
      getProviders: () => [
        {
          id: 'google-ai-ultra',
          name: 'Google AI Ultra plan',
          auth: {
            oauth: {
              name: 'Google AI Ultra plan',
              isSubscription: true,
              loginLabel: 'Sign in with Google (AI Ultra)',
              signedInLabel: 'Google AI Ultra plan connected',
            },
          },
        },
      ],
      getProvider(id) {
        return this.getProviders().find((item) => item.id === id)
      },
      getModels: () => [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      ],
      hasConfiguredAuth: () => false,
      async login(providerId, type, interaction) {
        assert.equal(providerId, 'google-ai-ultra')
        assert.equal(type, 'oauth')
        interaction.notify({
          type: 'auth_url',
          url: 'https://accounts.google.com/o/oauth2/v2/auth?state=test',
          instructions: 'Sign in with your Google AI Ultra account',
        })
        const manualController = new AbortController()
        const pasted = await interaction.prompt({
          type: 'manual_code',
          message: 'Paste redirect URL',
          placeholder: 'http://127.0.0.1:12345/oauth2callback?code=...',
          signal: manualController.signal,
        })
        assert.equal(pasted, 'http://127.0.0.1:12345/oauth2callback?code=abc')
        interaction.notify({ type: 'progress', message: 'Finishing sign-in...' })
        return { type: 'oauth', access: 'acc', refresh: 'ref', expires: nowValue + HOUR_MS }
      },
      async logout(providerId) {
        loggedOut = providerId
      },
    }

    const service = new ProviderOAuthService({
      getModelRuntime: () => fakeRuntime,
      appConfigPath,
      now: () => nowValue,
      onLoginSucceeded: async () => ({ provider: 'google-ai-ultra' }),
      onLogoutSucceeded: async () => ({ provider: 'openai' }),
    })

    const listed = await service.listProviders()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].id, 'google-ai-ultra')
    assert.equal(listed[0].grantTtlDays, 7)

    const started = await service.startLogin('google-ai-ultra')
    assert.equal(started.status, 'waiting')
    assert.match(started.authUrl, /^https:\/\/accounts\.google\.com/)
    assert.equal(started.prompt?.type, 'manual_code')

    service.submitPrompt(started.loginId, {
      promptId: started.prompt.promptId,
      value: 'http://127.0.0.1:12345/oauth2callback?code=abc',
    })

    // 等待异步 login 完成
    for (let i = 0; i < 40; i += 1) {
      const state = service.getLoginSession(started.loginId)
      if (state.status === 'succeeded') break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const finalState = service.getLoginSession(started.loginId)
    assert.equal(finalState.status, 'succeeded')
    assert.deepEqual(finalState.config, { provider: 'google-ai-ultra' })

    const meta = await readOAuthMeta(appConfigPath)
    assert.equal(meta['google-ai-ultra'].signedInAt, nowValue)
    assert.equal(meta['google-ai-ultra'].grantExpiresAt, nowValue + 7 * DAY_MS)

    await markOAuthExpired(appConfigPath, 'google-ai-ultra', 'invalid_grant', nowValue + 1000)
    const expiredMeta = await readOAuthMeta(appConfigPath)
    assert.equal(expiredMeta['google-ai-ultra'].invalidatedReason, 'invalid_grant')

    await recordOAuthSignIn(appConfigPath, 'google-ai-ultra', nowValue + 2000)
    const renewedMeta = await readOAuthMeta(appConfigPath)
    assert.equal(renewedMeta['google-ai-ultra'].invalidatedAt, undefined)

    await service.logout('google-ai-ultra')
    assert.equal(loggedOut, 'google-ai-ultra')
    const afterLogout = await readOAuthMeta(appConfigPath)
    assert.equal(afterLogout['google-ai-ultra'], undefined)
    service.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

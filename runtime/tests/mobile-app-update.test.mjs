// 移动 App 更新门禁：独立 app-v 版本必须同时进入原生包、发布清单与移动桥权限。
import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import test from 'node:test'
import { load as loadYaml } from 'js-yaml'
import { isAppExclusivePath, isAppOwnedPath } from '../../scripts/app-paths.mjs'

test('移动 App 更新实现归独立 App 发布通道', () => {
  const path = 'src-tauri/src/mobile/update.rs'
  assert.equal(isAppExclusivePath(path), true)
  assert.equal(isAppOwnedPath(path), true)
})

test('统一 release 命令自动检测，App 通道与组件发布同批并行派发', async () => {
  const [release, manifest] = await Promise.all([
    readFile('scripts/release.mjs', 'utf8'),
    readFile('package.json', 'utf8').then(JSON.parse),
  ])

  assert.equal(manifest.scripts.release, 'node scripts/release.mjs')
  assert.equal(manifest.scripts['app:release'], undefined)
  await assert.rejects(access('scripts/release-app.mjs'), (error) => error?.code === 'ENOENT')
  assert.match(release, /appReleasePaths/)
  assert.match(release, /component === 'app' \? 'release-app\.yml' : 'release\.yml'/)
  assert.match(release, /releaseOrder = \{ tui: 0, runtime: 1, app: 2, desktop: 3 \}/)
  // App 在第一批派发，不等桌面版。
  assert.match(release, /filter\(\(\{ component \}\) => component !== 'desktop'\)/)
})

test('App Release 默认使用官方 Runner，备用入口选择指定的自托管机器', async () => {
  const workflow = await readFile('.github/workflows/release-app.yml', 'utf8')
  const document = loadYaml(workflow)
  const expectedRunners = {
    prepare: ['ubuntu-latest', 'pisper-linux'],
    'embedded-runtime': ['ubuntu-latest', 'pisper-linux'],
    android: ['ubuntu-latest', 'pisper-linux'],
    ios: ['macos-26', 'pisper-macos'],
    publish: ['ubuntu-latest', 'pisper-linux'],
  }

  assert.deepEqual(Object.keys(document.jobs), Object.keys(expectedRunners))
  for (const [job, [hosted, local]] of Object.entries(expectedRunners)) {
    assert.equal(
      document.jobs[job]['runs-on'],
      `\${{ inputs.self_hosted && fromJSON('["self-hosted", "${local}"]') || '${hosted}' }}`,
      job,
    )
  }
  assert.equal(
    document.env.GIT_CONFIG_GLOBAL,
    '${{ github.workspace }}/../pisper-app-release-gitconfig-${{ github.run_id }}',
  )
  assert.equal(document.env.GIT_CONFIG_NOSYSTEM, '1')
})

test('Android 与 iOS 发布包都写入独立 App 版本', async () => {
  const [workflow, localBuild] = await Promise.all([
    readFile('.github/workflows/release-app.yml', 'utf8'),
    readFile('scripts/build-mobile-android.mjs', 'utf8'),
  ])

  assert.match(workflow, /android build[\s\S]*--config '\{"version":"\$\{\{ inputs\.version \}\}"/)
  assert.match(workflow, /VERSION_CONFIG='\{"version":"\$\{\{ inputs\.version \}\}"\}'/)
  assert.match(
    workflow,
    /ios build --ci --no-sign[\s\S]*--config src-tauri\/tauri\.mobile-ios\.conf\.json[\s\S]*--config "\$VERSION_CONFIG"/,
  )
  assert.match(localBuild, /mobile-package\.json/)
  assert.match(localBuild, /version: mobileVersion/)
})

test('App Release 仅在 Android 与 iOS 产物都成功时发布', async () => {
  const workflow = await readFile('.github/workflows/release-app.yml', 'utf8')
  assert.match(workflow, /needs\.ios\.result == 'success'/)
  assert.doesNotMatch(workflow, /name: Build iOS app[^\n]*best-effort/)
  for (const asset of [
    'artifacts/pisper-ios-unsigned.ipa',
    'artifacts/pisper-ios-unsigned.ipa.minisig',
    'artifacts/README-ios.txt',
  ]) {
    assert.match(workflow, new RegExp(`test -f ${asset.replaceAll('.', '\\.')}`))
  }
})

test('App manifest 提供平台资产、更新说明与发布日期', async () => {
  const prepare = await readFile('scripts/prepare-app-release.mjs', 'utf8')
  for (const field of [
    "apk: 'app-universal-release-signed.apk'",
    "ipa: 'pisper-ios-unsigned.ipa'",
  ]) {
    assert.match(prepare, new RegExp(field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
  assert.match(prepare, /notes: body/)
  assert.match(prepare, /releaseDate: date/)
})

test('移动桥只开放受控的 App 更新命令', async () => {
  const [permissions, implementation] = await Promise.all([
    readFile('src-tauri/permissions/mobile.toml', 'utf8'),
    readFile('src-tauri/src/mobile/update.rs', 'utf8'),
  ])
  for (const command of ['mobile_app_info', 'mobile_check_app_update', 'mobile_open_app_update']) {
    assert.match(permissions, new RegExp(`"${command}"`))
  }
  assert.match(implementation, /https:\/\/ling-kong-ran\.github\.io\/pisper\/latest-app\.json/)
  assert.match(implementation, /github\.com\/ling-kong-ran\/pisper\/releases/)
  assert.match(implementation, /AUTOMATIC_CHECK_INTERVAL/)
})

test('移动端公开 HTTPS 更新请求加载可信根证书，配对连接仍独立锁定指纹', async () => {
  const [manifest, pinning] = await Promise.all([
    readFile('src-tauri/Cargo.toml', 'utf8'),
    readFile('src-tauri/src/mobile/pinning.rs', 'utf8'),
  ])

  assert.match(manifest, /reqwest = \{[\s\S]*?"rustls-tls-webpki-roots"[\s\S]*?\]/)
  assert.match(pinning, /use_preconfigured_tls\(tls\)/)
  assert.match(pinning, /with_custom_certificate_verifier/)
})

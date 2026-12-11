import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('main desktop source and dependencies are Tauri-only', async () => {
  await assert.rejects(access('electron'), (error) => error?.code === 'ENOENT')
  await assert.rejects(access('design'), (error) => error?.code === 'ENOENT')
  await assert.rejects(access('scripts/generate-icons.mjs'), (error) => error?.code === 'ENOENT')
  const [packageSource, seaBuild] = await Promise.all([
    readFile('package.json', 'utf8'),
    readFile('scripts/build-sea.mjs', 'utf8'),
  ])
  const packageJson = JSON.parse(packageSource)
  const dependencies = { ...packageJson.dependencies, ...packageJson.devDependencies }
  for (const name of [
    'electron',
    'electron-builder',
    'electron-updater',
    '@electron/asar',
    'sharp',
  ]) {
    assert.equal(dependencies[name], undefined)
  }
  assert.equal(packageJson.scripts.icons, undefined)
  assert.doesNotMatch(seaBuild, /generate-icons|design[/\\]|join\(root, 'build'\)/)
})

test('SEA builder imports and applies the final size-manifest assertion', async () => {
  const seaBuild = await readFile('scripts/build-sea.mjs', 'utf8')

  assert.match(
    seaBuild,
    /import\s*\{[^}]*\bassertSizeManifest\b[^}]*\}\s*from '\.\/sea-runtime\.mjs'/,
  )
  assert.match(seaBuild, /assertSizeManifest\(manifest, \{ requireExecutable: true \}\)/)
})

test('desktop shells update themselves through the Tauri updater, driven only from Rust', async () => {
  const [cargo, config, library, bridge, permissions, workflow, updateHook] = await Promise.all([
    readFile('src-tauri/Cargo.toml', 'utf8'),
    readFile('src-tauri/tauri.conf.json', 'utf8'),
    readFile('src-tauri/src/desktop_shell/mod.rs', 'utf8'),
    readFile('src-tauri/src/desktop_shell/desktop-bridge.js', 'utf8'),
    readFile('src-tauri/permissions/desktop.toml', 'utf8'),
    readFile('.github/workflows/release.yml', 'utf8'),
    readFile('src/features/updates/useAppUpdate.ts', 'utf8'),
  ])
  const capabilities = await Promise.all(
    (await readdir('src-tauri/capabilities')).map((name) =>
      readFile(`src-tauri/capabilities/${name}`, 'utf8'),
    ),
  )

  assert.match(cargo, /tauri-plugin-updater/)
  assert.ok(JSON.parse(config).plugins.updater.pubkey)
  assert.match(library, /tauri_plugin_updater::Builder::new\(\)/)
  // 插件自带的 JS 命令不授权给任何 WebView：检查、下载和安装都经 shell_installer 的窄命令。
  for (const capability of capabilities) assert.doesNotMatch(capability, /updater:/)
  assert.match(bridge, /install: \(\) => invoke\('desktop_install_shell_update'\)/)
  // 早年的整包更新桥接和组件更新都已移除。
  assert.doesNotMatch(bridge, /checkForUpdates|downloadUpdate|installUpdate|ComponentUpdate/)
  assert.doesNotMatch(permissions, /desktop_(?:check_for|download|install)_update|component_update/)
  assert.match(workflow, /Create multi-platform updater manifest/)
  assert.match(workflow, /create-tauri-update-manifest\.mjs/)
  assert.doesNotMatch(updateHook, /checkForUpdates|legacyShellUpdateRef/)
})

test('main desktop window leaves HTML5 drag and drop to the webview', async () => {
  const library = await readFile('src-tauri/src/desktop_shell/mod.rs', 'utf8')
  const mainWindow = library.slice(
    library.indexOf('WebviewWindowBuilder::new(app, "main"'),
    library.indexOf('fn show_main_window'),
  )

  assert.match(mainWindow, /\.disable_drag_drop_handler\(\)/)
})

test('closing the macOS main window keeps it reopenable from the Dock', async () => {
  const library = await readFile('src-tauri/src/desktop_shell/mod.rs', 'utf8')

  assert.match(
    library,
    /WindowEvent::CloseRequested[\s\S]*api\.prevent_close\(\)[\s\S]*window\.hide\(\)/,
  )
  assert.match(library, /RunEvent::Reopen \{ \.\. \}[\s\S]*show_main_window\(app\)/)
})

test('transparent desktop pet enables the required macOS Tauri API', async () => {
  const [cargo, config, desktopPet] = await Promise.all([
    readFile('src-tauri/Cargo.toml', 'utf8'),
    readFile('src-tauri/tauri.conf.json', 'utf8'),
    readFile('src-tauri/src/desktop_shell/desktop_pet.rs', 'utf8'),
  ])

  assert.match(desktopPet, /\.transparent\(true\)/)
  assert.match(cargo, /^tauri = \{[^\n]*"macos-private-api"/m)
  assert.equal(JSON.parse(config).app.macOSPrivateApi, true)
})

test('release quality stages both desktop sidecars before checking Rust', async () => {
  const workflow = await readFile('.github/workflows/release.yml', 'utf8')
  const qualityJob = workflow.slice(workflow.indexOf('quality:'), workflow.indexOf('  build:'))
  const cargoCheck = qualityJob.indexOf('cargo check')

  assert.ok(qualityJob.indexOf('npm run sidecar:sea') < cargoCheck)
  assert.ok(qualityJob.indexOf('npm run tui:stage') < cargoCheck)
  assert.doesNotMatch(qualityJob, /sandbox:stage|agent-sandboxd/)
})

test('desktop updater metadata reads bundled component versions from the desktop manifest', async () => {
  const build = await readFile('src-tauri/build.rs', 'utf8')

  assert.match(build, /fn desktop_package\(\) -> serde_json::Value/)
  assert.match(build, /read_to_string\("desktop-package\.json"\)/)
  assert.match(build, /manifest_version\(&desktop_package, &\["version"\]\)/)
  assert.match(build, /manifest_version\(&desktop_package, &\["bundled", "runtime"\]\)/)
  assert.match(build, /manifest_version\(&desktop_package, &\["bundled", "tui"\]\)/)
  assert.doesNotMatch(build, /package_version\(/)
  assert.doesNotMatch(build, /\.\.\/package\.json|\.\.\/src-tui\/Cargo\.toml/)
})

test('Windows test harnesses reuse the valid Tauri resource without replacing binary input', async () => {
  const [build, library, binary] = await Promise.all([
    readFile('src-tauri/build.rs', 'utf8'),
    readFile('src-tauri/src/desktop_shell/mod.rs', 'utf8'),
    readFile('src-tauri/src/main.rs', 'utf8'),
  ])

  assert.match(build, /std::fs::copy\(&generated, &test_resource\)/)
  assert.match(build, /cargo:rustc-link-search=native=/)
  assert.doesNotMatch(build, /std::fs::rename|!<arch>|rustc-link-arg-tests/)
  assert.match(library, /#\[cfg\(all\(test, target_os = "windows"\)\)\]/)
  assert.match(library, /#\[link\(name = "pisper_test_resource", kind = "static"\)\]/)
  assert.doesNotMatch(binary, /pisper_test_resource/)
})

test('desktop packaging rebuilds and audits production assets before invoking Tauri', async () => {
  const packager = await readFile('scripts/package-tauri-release.mjs', 'utf8')
  const frontendBuild = packager.indexOf("path.join(root, 'scripts', 'build-frontend.mjs')")
  const bundleAudit = packager.indexOf("path.join(root, 'scripts', 'check-bundle-budget.mjs')")
  const tauriBuild = packager.indexOf("const buildArgs = [tauriCli, 'build'")

  assert.ok(frontendBuild >= 0)
  assert.ok(bundleAudit > frontendBuild)
  assert.ok(tauriBuild > bundleAudit)
})

test('Windows GNU packages carry the WebView2 loader through an explicit Rust target', async () => {
  const [packager, staging] = await Promise.all([
    readFile('scripts/package-tauri-release.mjs', 'utf8'),
    readFile('scripts/stage-tauri-artifacts.mjs', 'utf8'),
  ])

  assert.match(packager, /capture\(process\.env\.RUSTC \|\| 'rustc', \['-vV'\]/)
  assert.match(packager, /rustTarget\.endsWith\('-windows-gnu'\)/)
  assert.match(packager, /tauriTargetArgs\.push\('--target', rustTarget\)/)
  assert.match(packager, /env\.PISPER_TAURI_BUNDLE_DIR = bundleDir/)
  assert.match(staging, /process\.env\.PISPER_TAURI_BUNDLE_DIR/)
})

test('Windows standard and offline installers preserve distinct WebView2 strategies when signed', async () => {
  const config = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'))
  const updaterConfig = JSON.parse(await readFile('src-tauri/tauri.updater.conf.json', 'utf8'))
  const offlineConfig = JSON.parse(
    await readFile('src-tauri/tauri.windows-offline.conf.json', 'utf8'),
  )
  // 签名不能改变依赖策略；完整运行时仅进入单独的离线安装包。
  for (const windows of [
    config.bundle.windows,
    { ...config.bundle.windows, ...updaterConfig.bundle?.windows },
  ]) {
    assert.equal(windows.webviewInstallMode.type, 'embedBootstrapper')
    assert.equal(windows.webviewInstallMode.silent, true)
    // Tauri 的最低版本升级分支调用在线 Edge Update，不应重新引入安装时联网。
    assert.ok(!windows.minimumWebview2Version)
  }
  const offline = {
    ...config.bundle.windows,
    ...updaterConfig.bundle?.windows,
    ...offlineConfig.bundle.windows,
  }
  assert.equal(offline.webviewInstallMode.type, 'offlineInstaller')
  assert.equal(offline.webviewInstallMode.silent, true)
  assert.ok(!offline.minimumWebview2Version)
})

test('Windows dependency notices precede downloads and provide localized recovery instructions', async () => {
  const config = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'))
  const nsis = config.bundle.windows.nsis
  const hooks = await readFile(join('src-tauri', nsis.installerHooks), 'utf8')
  assert.match(hooks, /Section "-Pisper prerequisites"/)
  assert.match(hooks, /ReadRegStr.*HKLM/)
  assert.match(hooks, /ReadRegStr.*HKCU/)
  assert.match(hooks, /IfSilent/)
  assert.match(hooks, /MessageBox MB_OKCANCEL/)
  assert.match(hooks, /PISPER_OFFLINE_INSTALLER/)
  assert.match(hooks, /offline-setup\.exe/)
  const offlineConfig = JSON.parse(
    await readFile('src-tauri/tauri.windows-offline.conf.json', 'utf8'),
  )
  const offlineHooks = await readFile(
    join('src-tauri', offlineConfig.bundle.windows.nsis.installerHooks),
    'utf8',
  )
  // Windows makensis 无法解析盘符路径中的混合分隔符。
  assert.ok(offlineHooks.includes('${__FILEDIR__}\\prerequisites.nsh'))
  assert.doesNotMatch(offlineHooks, /\$\{__FILEDIR__\}\//)
  // 已装着旧 WebView2 的内网机器：Tauri 只在缺失时安装，离线包要在安装阶段用随包安装程序升级它。
  const cleanupHooks = await readFile('src-tauri/installer/cleanup.nsh', 'utf8')
  assert.match(
    cleanupHooks,
    /!macro NSIS_HOOK_PREINSTALL[\s\S]*CheckIfAppIsRunning[\s\S]*!ifdef PISPER_OFFLINE_INSTALLER\s+!insertmacro PisperUpgradeWebView2\s+!endif[\s\S]*!macroend/,
  )
  const upgrade = hooks.match(/!macro PisperUpgradeWebView2\b([\s\S]*?)!macroend/)?.[1]
  assert.ok(upgrade, 'offline WebView2 upgrade macro is missing')
  // 自动更新、静默安装和刚由 Tauri 装上的情况都不再运行；整机版要以管理员身份运行才会被升级。
  assert.match(upgrade, /\$UpdateMode <> 1/)
  assert.match(upgrade, /\$PisperWebView2WasMissing <> 1/)
  assert.match(upgrade, /\$\{AndIfNot\} \$\{Silent\}/)
  // 与 Tauri 区段同一个源文件和文件名：NSIS 只存一份，CI 也只会解出一个随包安装程序。
  assert.ok(
    upgrade.includes(
      'File "/oname=$TEMP\\MicrosoftEdgeWebView2RuntimeInstaller.exe" "${WEBVIEW2INSTALLERPATH}"',
    ),
  )
  assert.match(
    upgrade,
    /ExecShellWait "runas" "\$TEMP\\MicrosoftEdgeWebView2RuntimeInstaller\.exe" "\/silent \/install"/,
  )
  assert.match(
    upgrade,
    /WriteRegStr SHCTX "\$\{MANUPRODUCTKEY\}" "WebView2UpdatedBy" "\$\{VERSION\}"/,
  )
  assert.match(cleanupHooks, /DeleteRegValue SHCTX "\$\{MANUPRODUCTKEY\}" "WebView2UpdatedBy"/)
  const requiredKeys = [
    'installingWebview2',
    'webview2Downloading',
    'webview2AbortError',
    'webview2InstallError',
  ]
  for (const language of ['English', 'SimpChinese']) {
    assert.ok(nsis.languages.includes(language))
    const strings = await readFile(join('src-tauri', nsis.customLanguageFiles[language]), 'utf8')
    for (const key of requiredKeys) assert.match(strings, new RegExp(`LangString ${key} `))
    assert.match(strings, /offline-setup\.exe/)
    assert.match(strings, /exit code \$1|错误码 \$1|错误.*\$1/)
    assert.doesNotMatch(strings, /\{\{product_name\}\}/)
  }
  const desktop = await readFile('src-tauri/src/desktop_shell/mod.rs', 'utf8')
  assert.ok(
    desktop.indexOf('tauri::webview_version()') < desktop.indexOf('tauri::Builder::default()'),
  )
  assert.match(desktop, /missing_bundled_file/)
  assert.match(desktop, /StartupStage::Runtime/)
  assert.match(desktop, /StartupStage::Desktop/)
  assert.doesNotMatch(desktop, /expect\("failed to build Pisper WebView application"\)/)
})

test('desktop startup refreshes only an existing managed TUI installation', async () => {
  const [manager, desktop] = await Promise.all([
    readFile('src-tauri/src/desktop_shell/cli_manager.rs', 'utf8'),
    readFile('src-tauri/src/desktop_shell/mod.rs', 'utf8'),
  ])

  assert.match(manager, /pub fn refresh_managed_cli\(app: &AppHandle\)/)
  assert.equal(
    manager.match(
      /if !has_managed_marker\((?:marker|contents)\.as_deref\(\)\) \{\s*return Ok\(false\);/g,
    )?.length,
    2,
  )
  assert.match(manager, /marker\.as_deref\(\) != Some\(expected_marker\(app\)\?\.as_str\(\)\)/)
  assert.match(manager, /payload_size=\{payload_size\}/)
  assert.match(manager, /install_windows\(app\)\?/)
  assert.match(manager, /install_unix\(app\)\?/)
  const refresh = desktop.indexOf('cli_manager::refresh_managed_cli(app.handle())')
  const sidecar = desktop.indexOf('let (child, ready) = start_sidecar(app)?')
  assert.ok(refresh >= 0)
  assert.ok(sidecar > refresh)
  assert.match(desktop, /if let Err\(error\) = cli_manager::refresh_managed_cli\(app\.handle\(\)\)/)
})

test('desktop bundles the TUI behind the narrow CLI management bridge', async () => {
  const [configSource, packageSource, bridge, permissions, manager] = await Promise.all([
    readFile('src-tauri/tauri.conf.json', 'utf8'),
    readFile('package.json', 'utf8'),
    readFile('src-tauri/src/desktop_shell/desktop-bridge.js', 'utf8'),
    readFile('src-tauri/permissions/desktop.toml', 'utf8'),
    readFile('src-tauri/src/desktop_shell/cli_manager.rs', 'utf8'),
  ])
  const config = JSON.parse(configSource)
  const packageJson = JSON.parse(packageSource)

  assert.deepEqual(config.bundle.externalBin, ['binaries/pisper-sidecar', 'binaries/pisper-cli'])
  assert.doesNotMatch(packageJson.scripts['desktop:webview:build'], /sandbox/)
  assert.match(packageJson.scripts['desktop:webview:build'], /npm run tui:stage/)
  assert.doesNotMatch(manager, /PISPER_SANDBOX_PATH|agent-sandboxd/)
  for (const command of [
    'desktop_get_cli_status',
    'desktop_install_cli',
    'desktop_uninstall_cli',
  ]) {
    assert.match(bridge, new RegExp(command))
    assert.match(permissions, new RegExp(command))
  }
  assert.match(manager, /PISPER_CLI_MANAGED_V1/)
  assert.match(manager, /WM_SETTINGCHANGE/)
  assert.match(manager, /\.local.*bin/s)
})

test('release workflow validates all assets before the bot commits, tags, and publishes', async () => {
  const workflow = await readFile('.github/workflows/release.yml', 'utf8')
  const validator = workflow.indexOf('node scripts/validate-tauri-release-assets.mjs')
  const versionCommit = workflow.indexOf(
    'git commit -m "chore(release-$RELEASE_COMPONENT): $RELEASE_TAG"',
  )
  const atomicPush = workflow.indexOf('git push --atomic origin')
  const draftUpload = workflow.indexOf('gh release create "$RELEASE_TAG"')
  const publish = workflow.indexOf('gh release edit "$RELEASE_TAG"')

  assert.ok(validator >= 0)
  assert.ok(versionCommit > validator)
  assert.ok(atomicPush > versionCommit)
  assert.ok(draftUpload > atomicPush)
  assert.ok(publish > draftUpload)
  assert.match(workflow, /git config user\.name "github-actions\[bot\]"/)
  assert.match(workflow, /--verify-tag/)
  assert.match(workflow, /--draft/)
  assert.match(workflow, /trap rollback ERR/)
  assert.doesNotMatch(workflow, /push:\s*\n\s*tags:/)
  assert.doesNotMatch(workflow, /softprops\/action-gh-release|gh release download/)
})

test('release workflow stages version metadata without exposing it before all builds pass', async () => {
  const workflow = await readFile('.github/workflows/release.yml', 'utf8')
  const prepare = workflow.slice(workflow.indexOf('  prepare:'), workflow.indexOf('  quality:'))
  const release = workflow.slice(workflow.indexOf('  release:'))

  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /component:/)
  assert.match(workflow, /source_sha:/)
  assert.match(prepare, /git fetch origin release/)
  assert.match(
    prepare,
    /node scripts\/verify-release-head\.mjs "\$RELEASE_SOURCE_SHA" origin\/release/,
  )
  assert.match(
    prepare,
    /node scripts\/stage-release-version\.mjs "\$RELEASE_COMPONENT" "\$RELEASE_VERSION"/,
  )
  assert.match(prepare, /name: release-source/)
  assert.match(prepare, /src-tauri\/desktop-package\.json/)
  assert.match(release, /remote_source=.*origin\/\$RELEASE_BRANCH/)
  assert.match(
    release,
    /node scripts\/verify-release-head\.mjs "\$RELEASE_SOURCE_SHA" "\$remote_source"/,
  )
  assert.match(release, /git rebase --onto "\$remote_source" "\$RELEASE_SOURCE_SHA" HEAD/)
  assert.match(release, /refs\/tags\/\$RELEASE_TAG/)
})

test('release assets reject legacy updater metadata and unexpected files', async () => {
  const version = '0.4.1'
  const directory = await mkdtemp(join(tmpdir(), 'pisper-release-assets-'))
  const expected = [
    'latest.json',
    `Pisper_${version}_darwin_aarch64.app.tar.gz`,
    `Pisper_${version}_darwin_aarch64.app.tar.gz.sig`,
    `Pisper_${version}_darwin_aarch64.dmg`,
    `Pisper_${version}_darwin_aarch64.dmg.sig`,
    `Pisper_${version}_linux_x86_64.AppImage`,
    `Pisper_${version}_linux_x86_64.AppImage.sig`,
    `Pisper_${version}_linux_x86_64.deb`,
    `Pisper_${version}_windows_x86_64-setup.exe`,
    `Pisper_${version}_windows_x86_64-setup.exe.sig`,
    `Pisper_${version}_windows_x86_64-offline-setup.exe`,
    `Pisper_${version}_windows_x86_64-offline-setup.exe.sig`,
    ...['darwin_aarch64', 'linux_x86_64', 'windows_x86_64']
      .map((platform) => `Pisper_Desktop_${version}_${platform}.tar.gz`)
      .flatMap((archive) => [archive, `${archive}.sig`]),
  ]

  try {
    await Promise.all(expected.map((name) => writeFile(join(directory, name), 'artifact')))
    const valid = spawnSync(
      process.execPath,
      ['scripts/validate-tauri-release-assets.mjs', `v${version}`, directory],
      { encoding: 'utf8' },
    )
    assert.equal(valid.status, 0, valid.stderr)

    for (const name of expected.filter((entry) => entry.includes('-offline-setup.exe'))) {
      await rm(join(directory, name))
      const missingOffline = spawnSync(
        process.execPath,
        ['scripts/validate-tauri-release-assets.mjs', `v${version}`, directory],
        { encoding: 'utf8' },
      )
      assert.notEqual(missingOffline.status, 0)
      assert.match(missingOffline.stderr, /Missing release assets:.*offline-setup/)
      await writeFile(join(directory, name), 'artifact')
    }

    // 壳后台下载 dmg 前要验签：发布缺 dmg 签名必须在提交版本号之前失败。
    await rm(join(directory, `Pisper_${version}_darwin_aarch64.dmg.sig`))
    const missingDmgSignature = spawnSync(
      process.execPath,
      ['scripts/validate-tauri-release-assets.mjs', `v${version}`, directory],
      { encoding: 'utf8' },
    )
    assert.notEqual(missingDmgSignature.status, 0)
    assert.match(missingDmgSignature.stderr, /Missing release assets:.*darwin_aarch64\.dmg\.sig/)
    await writeFile(join(directory, `Pisper_${version}_darwin_aarch64.dmg.sig`), 'artifact')

    await writeFile(join(directory, 'latest.yml'), 'version: 0.3.3')
    const invalid = spawnSync(
      process.execPath,
      ['scripts/validate-tauri-release-assets.mjs', `v${version}`, directory],
      { encoding: 'utf8' },
    )
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /Unexpected release assets: latest\.yml/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('Windows variants stage independently and only the standard installer enters automatic updates', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-windows-variants-'))
  const bundle = join(directory, 'bundle')
  const staging = join(directory, 'staged')
  const { version } = JSON.parse(await readFile('src-tauri/desktop-package.json', 'utf8'))
  const installerName = `Pisper_${version}_windows_x86_64-setup.exe`
  const offlineName = `Pisper_${version}_windows_x86_64-offline-setup.exe`
  const output = join(directory, 'latest.json')
  const stage = (offline = false) =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        // 仅模拟脚本的平台分支；真实 NSIS 构建与签名由 Windows CI 验证。
        `Object.defineProperty(process, 'platform', { value: 'win32' });
     Object.defineProperty(process, 'arch', { value: 'x64' });
     process.argv.push('--require-signature'${offline ? ", '--windows-offline'" : ''});
     await import('./scripts/stage-tauri-artifacts.mjs');`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, PISPER_TAURI_BUNDLE_DIR: bundle, PISPER_TAURI_STAGE_DIR: staging },
      },
    )
  try {
    await mkdir(bundle)
    await writeFile(join(bundle, 'Pisper-test-setup.exe'), 'standard-installer')
    await writeFile(join(bundle, 'Pisper-test-setup.exe.sig'), 'standard-signature')
    const standard = stage()
    assert.equal(standard.status, 0, standard.stderr)
    await writeFile(join(bundle, 'Pisper-test-setup.exe'), 'offline-installer')
    await writeFile(join(bundle, 'Pisper-test-setup.exe.sig'), 'offline-signature')
    const offline = stage(true)
    assert.equal(offline.status, 0, offline.stderr)
    assert.equal(
      await readFile(join(staging, 'windows-x86_64', installerName), 'utf8'),
      'standard-installer',
    )
    assert.equal(
      await readFile(join(staging, 'windows-x86_64-offline', offlineName), 'utf8'),
      'offline-installer',
    )
    const manifest = spawnSync(
      process.execPath,
      ['scripts/create-tauri-update-manifest.mjs', `v${version}`, staging, '--output', output],
      { encoding: 'utf8' },
    )
    assert.equal(manifest.status, 0, manifest.stderr)
    const { platforms } = JSON.parse(await readFile(output, 'utf8'))
    assert.equal(platforms['windows-x86_64'].signature, 'standard-signature')
    assert.ok(platforms['windows-x86_64'].url.endsWith(`/${installerName}`))
    assert.equal(Object.keys(platforms).length, 1)
    await rm(join(staging, 'windows-x86_64'), { recursive: true })
    const offlineOnly = spawnSync(
      process.execPath,
      ['scripts/create-tauri-update-manifest.mjs', `v${version}`, staging, '--output', output],
      { encoding: 'utf8' },
    )
    assert.notEqual(offlineOnly.status, 0)
    assert.match(offlineOnly.stderr, /No signed Tauri updater artifacts/)
    await rm(join(bundle, 'Pisper-test-setup.exe.sig'))
    assert.match(stage(true).stderr, /Missing updater signature/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('macOS staging signs the dmg and the manifest offers it without changing updater fields', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-macos-dmg-'))
  const bundle = join(directory, 'bundle')
  const staging = join(directory, 'staged')
  const keyPath = join(directory, 'test.key')
  const output = join(directory, 'latest.json')
  const { version } = JSON.parse(await readFile('src-tauri/desktop-package.json', 'utf8'))
  const tauriCli = join('node_modules', '@tauri-apps', 'cli', 'tauri.js')
  const dmgName = `Pisper_${version}_darwin_aarch64.dmg`
  const stage = (env) =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        // 仅模拟脚本的 macOS 分支；签名用测试时现生成的一次性密钥，真正的 dmg 由 macOS 构建机产出。
        `Object.defineProperty(process, 'platform', { value: 'darwin' });
     Object.defineProperty(process, 'arch', { value: 'arm64' });
     process.argv.push('--require-signature');
     await import('./scripts/stage-tauri-artifacts.mjs');`,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PISPER_TAURI_BUNDLE_DIR: bundle,
          PISPER_TAURI_STAGE_DIR: staging,
          ...env,
        },
      },
    )
  const createManifest = () =>
    spawnSync(
      process.execPath,
      ['scripts/create-tauri-update-manifest.mjs', `v${version}`, staging, '--output', output],
      { encoding: 'utf8' },
    )
  try {
    const generated = spawnSync(
      process.execPath,
      [tauriCli, 'signer', 'generate', '--ci', '-p', '', '-w', keyPath, '-f'],
      { encoding: 'utf8' },
    )
    assert.equal(generated.status, 0, generated.stderr)
    await mkdir(join(bundle, 'dmg'), { recursive: true })
    await mkdir(join(bundle, 'macos'), { recursive: true })
    await writeFile(join(bundle, 'dmg', 'Pisper_test_aarch64.dmg'), 'disk-image')
    await writeFile(join(bundle, 'macos', 'Pisper.app.tar.gz'), 'updater-archive')
    await writeFile(join(bundle, 'macos', 'Pisper.app.tar.gz.sig'), 'updater-signature')

    const signed = stage({
      TAURI_SIGNING_PRIVATE_KEY: await readFile(keyPath, 'utf8'),
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '',
    })
    assert.equal(signed.status, 0, signed.stderr)
    const signature = (
      await readFile(join(staging, 'darwin-aarch64', `${dmgName}.sig`), 'utf8')
    ).trim()
    assert.match(
      Buffer.from(signature, 'base64').toString('utf8'),
      /^untrusted comment: signature from tauri secret key\n/,
    )

    const manifest = createManifest()
    assert.equal(manifest.status, 0, manifest.stderr)
    const { platforms } = JSON.parse(await readFile(output, 'utf8'))
    const darwin = platforms['darwin-aarch64']
    // Tauri 更新器读的两个字段保持原样，dmg 只出现在附加的 installer 字段里。
    assert.equal(darwin.signature, 'updater-signature')
    assert.ok(darwin.url.endsWith(`/Pisper_${version}_darwin_aarch64.app.tar.gz`))
    assert.deepEqual(darwin.installer, {
      url: `https://github.com/ling-kong-ran/pisper/releases/download/v${version}/${dmgName}`,
      signature,
    })

    // 旧发布那样没有 dmg 签名时，清单与以前完全相同。
    await rm(join(staging, 'darwin-aarch64', `${dmgName}.sig`))
    const legacy = createManifest()
    assert.equal(legacy.status, 0, legacy.stderr)
    const legacyDarwin = JSON.parse(await readFile(output, 'utf8')).platforms['darwin-aarch64']
    assert.deepEqual(Object.keys(legacyDarwin).sort(), ['signature', 'url'])

    // 带签名凭据时 dmg 签不出来就失败，不能悄悄发出一个没签名的 dmg。
    const failed = stage({
      TAURI_SIGNING_PRIVATE_KEY: 'not a key',
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '',
    })
    assert.notEqual(failed.status, 0)
    assert.match(failed.stderr, /Failed to sign Pisper_.*\.dmg/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('Windows installer clears bundled folders on every install and leaves nothing behind on uninstall', async () => {
  const config = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'))
  const hooks = await readFile(join('src-tauri', config.bundle.windows.nsis.installerHooks), 'utf8')
  // 标准包与离线包共用 prerequisites.nsh，清理逻辑经它包含，两种安装包都生效。
  assert.ok(hooks.includes('!include "${__FILEDIR__}\\cleanup.nsh"'))
  const cleanup = await readFile('src-tauri/installer/cleanup.nsh', 'utf8')
  const macro = (name) => cleanup.match(new RegExp(`!macro ${name}\\b([\\s\\S]*?)!macroend`))?.[1]
  const clear = macro('PisperClearBundledDirs')
  // 随包目录全部在清理范围内：新增 resources 目录时这里必须跟着加，否则旧文件又会留下。
  const bundled = new Set(
    Object.values(config.bundle.resources).map((target) => target.split('/')[0]),
  )
  for (const directory of bundled) assert.ok(clear.includes(`RMDir /r "$INSTDIR\\${directory}"`))
  // 只删随包目录，绝不递归删除安装目录本身。
  assert.doesNotMatch(cleanup, /RMDir \/r "\$INSTDIR"/)

  // 升级时随包目录整套挪走（改名），由新版本启动后在后台删；改名失败时安装程序退回原地删除。
  const retire = macro('PisperRetireBundledDirs')
  for (const directory of bundled)
    assert.match(retire, new RegExp(`PisperRetireBundledDir "${directory}"`))
  assert.match(
    macro('PisperRetireBundledDir'),
    /Rename "\$INSTDIR\\\$\{name\}"[\s\S]*RMDir \/r "\$INSTDIR\\\$\{name\}"/,
  )
  assert.ok(clear.includes('RMDir /r "$INSTDIR\\${PISPER_RETIRED_DIR}"'))
  const desktopShell = await readFile('src-tauri/src/desktop_shell/mod.rs', 'utf8')
  const retiredDir = cleanup.match(/!define PISPER_RETIRED_DIR "([^"]+)"/)?.[1]
  assert.ok(
    retiredDir && desktopShell.includes(`const RETIRED_INSTALL_DIR: &str = "${retiredDir}";`),
  )
  assert.match(desktopShell, /remove_retired_install_files\(app\.handle\(\)\)/)

  // 程序还开着时先走运行检查；用户取消会中止安装，此时还没挪动任何东西。
  const preinstall = macro('NSIS_HOOK_PREINSTALL')
  assert.ok(
    preinstall.indexOf('CheckIfAppIsRunning') >= 0 &&
      preinstall.indexOf('CheckIfAppIsRunning') < preinstall.indexOf('PisperRetireBundledDirs 1'),
  )
  // 环境变量只给“先卸载旧版本”那一步用，安装完成后启动的 Pisper 不能继承。
  assert.match(preinstall, /SetEnvironmentVariable\(t "\$\{PISPER_UPGRADE_ENV\}", p 0\)/)

  // 手动覆盖安装默认先运行旧版本的卸载程序：第一页（不显示）记下命令行工具并标记这是升级。
  // 函数体在模板常量之前展开，标识只能写死，必须与 tauri.conf.json 一致。
  assert.ok(
    cleanup.includes(`!define PISPER_BUNDLE_ID "${config.identifier}"`),
    'PISPER_BUNDLE_ID must match the Tauri identifier',
  )
  assert.match(cleanup, /^Page custom PisperBeforeInstall$/m)
  assert.match(
    cleanup,
    /Function PisperBeforeInstall[\s\S]*SetEnvironmentVariable\(t "\$\{PISPER_UPGRADE_ENV\}", t "1"\)[\s\S]*StrCpy \$PisperCliWasInstalled 1[\s\S]*Abort\s+FunctionEnd/,
  )
  // 旧版本卸载程序删掉了命令行工具时放回托管标记，启动时 refresh_managed_cli 会装回去。
  assert.match(
    macro('NSIS_HOOK_POSTINSTALL'),
    /\$PisperCliWasInstalled = 1[\s\S]*FileWrite \$R8 "PISPER_CLI_MANAGED_V1/,
  )
  const cliManager = await readFile('src-tauri/src/desktop_shell/cli_manager.rs', 'utf8')
  assert.match(cliManager, /const MANAGED_MARKER: &str = "PISPER_CLI_MANAGED_V1";/)
  // 新版本的卸载程序认得这次是升级：只把随包目录挪走，不删用户环境。
  const preuninstall = macro('NSIS_HOOK_PREUNINSTALL')
  assert.match(preuninstall, /ReadEnvStr \$PisperUpgradeUninstall "\$\{PISPER_UPGRADE_ENV\}"/)
  assert.ok(
    preuninstall.indexOf('CheckIfAppIsRunning') < preuninstall.indexOf('PisperRetireBundledDirs 0'),
  )

  const uninstall = macro('NSIS_HOOK_POSTUNINSTALL')
  assert.match(
    uninstall,
    /\$\{If\} \$UpdateMode <> 1\s+\$\{AndIf\} \$PisperUpgradeUninstall != "1"/,
  )
  // 命令行工具：只动带托管标记的那份，并从用户 PATH 去掉它的目录。
  assert.match(
    uninstall,
    /\.pisper-cli-managed"[\s\S]*Delete \/REBOOTOK "\$LOCALAPPDATA\\\$\{BUNDLEID\}\\cli\\pisper\.exe"[\s\S]*Call un\.PisperRemoveUserPathEntry/,
  )
  assert.match(uninstall, /RMDir \/r "\$LOCALAPPDATA\\\$\{BUNDLEID\}\\components"/)
  // 会话与设置只在勾选“删除应用程序数据”时删除。
  assert.match(
    uninstall,
    /\$\{If\} \$DeleteAppDataCheckboxState = 1\s+RMDir \/r "\$PROFILE\\\.pisper"/,
  )
  // PATH 读到可能截断的长度时不写回，避免把用户的 PATH 写坏。
  assert.match(cleanup, /IntOp \$6 \$\{NSIS_MAX_STRLEN\} - 2/)
  assert.match(cleanup, /WriteRegExpandStr HKCU "Environment" "Path" \$1/)
  for (const language of ['English', 'SimpChinese']) {
    const strings = await readFile(
      join('src-tauri', config.bundle.windows.nsis.customLanguageFiles[language]),
      'utf8',
    )
    assert.match(strings, /LangString deleteAppData .*(sessions|会话)/)
  }
})

# 发布与自托管 Runner 手册

本手册承载从 `AGENTS.md` 拆出的发布操作细则；跨模块强制边界仍在仓库根目录的 `AGENTS.md`。

## 入口选择

- **常规发布（首选）**：使用 GitHub 官方托管 Runner，推送触发标签 `release-<patch|minor|major|X.Y.Z>`。
  ```bash
  npm run release -- patch                          # 本机触发（需要 gh）
  git push origin release:refs/tags/release-patch   # CI 触发，后缀同上
  ```
- **托管额度不足时**：优先使用自托管标签 `self-release-<patch|minor|major|X.Y.Z>`；Actions 额度用尽时走本机发布 `npm run release:local`。手动补发移动 App（`release-app.yml`）同样只在托管额度不足时勾选 `self_hosted`。
- **通用铁律**：
  - 发布只包含实质性行为、产物、安全或兼容性变更；纯文档、格式化和版本记账不单独发版。
  - 一切版本修改与标签创建由 `scripts/release.mjs`、`scripts/release-policy.mjs`、`scripts/release-local.mjs` 和 GitHub Actions 执行，不得手改版本或手动推送版本标签（`v*`、`tui-v*`、`runtime-v*`、`app-v*`、`npm-v*`）。
  - 触发标签必须指向 `release` 最新提交，用后即删；工作流运行期间或从 `plan` 到 `publish` 之间冻结 `release` 分支。

## 1. 自托管标签发布（`self-release-*`）

当 Actions 托管额度用尽且三台自托管 Runner 都在线时使用：

```bash
git push origin release:refs/tags/self-release-patch
```

- `.github/workflows/release-self-hosted-tag.yml` 仅使用自托管 Runner，依次执行：Linux 上 `release:local -- plan` → 调用 Windows、macOS、Linux 自托管 workflow 的 `stage=build` → 调用 Linux workflow 的 `stage=publish` → 有 App 变更时调用 `release-app.yml`。
- 触发标签用后即删，与 `release-*` 共用并发组，不会同时运行。
- 发 npm 需要仓库 Secret `NPM_TOKEN`（自托管 Runner 无法使用 npm 可信发布）；未配置时 `plan` 加 `--no-npm`，仅发 Desktop、TUI、Runtime 与 App。
- 中途失败时，修复后手动运行对应自托管 workflow 的 `stage=build` 或 `stage=publish` 续跑，**不要再次推送触发标签**（草稿中已有计划，`plan` 会拒绝重复创建）。App 失败时手动运行 `release-app.yml`。

## 2. 本机发布（`scripts/release-local.mjs`）

Actions 额度用尽时使用：

1. 在任一台机器的 `release` 分支、干净工作区运行：
   ```bash
   npm run release:local -- plan patch   # 或 minor / major / X.Y.Z
   ```
   执行发布前检查并为每个待发组件创建 GitHub 草稿 Release（计划存在草稿中）。缺少某平台构建机时可加 `--platforms=windows,darwin`（跳过平台停在上一版且不发 npm）。
2. 在各平台构建机检出 `plan` 打印的提交，运行 `npm run release:local -- build` 构建、签名并上传产物到草稿（重跑会覆盖同名产物）。
3. 运行 `npm run release:local -- status` 确认产物齐备后，在任一台机器运行 `npm run release:local -- publish` 校验产物、提交版本号、打标签并推送、发布草稿与发 npm。
   - 推送前出错会撤销本地版本提交和标签；推送后出错重跑 `publish` 会跳过提交和推送并从断点继续。计划文件在全部发完后删除。
   - 移动 App 仍只走 CI。

- **本机凭据**：仅存放在不入库的 `~/.config/pisper-release/env`（或 `PISPER_RELEASE_ENV` 指定文件），每行 `KEY=VALUE`：`GITHUB_TOKEN`、`TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；发 npm 加 `NPM_TOKEN`；macOS 桌面签名公证加 `APPLE_*`。

## 3. 自托管单平台与三平台组合发布

### 自托管 Windows Runner（`pisper-windows`）

1. **安全前提**：公开仓库下任何 fork PR 都可能添加 `runs-on: [self-hosted, pisper-windows]`。注册前必须在 Settings → Actions 将 “Fork pull request workflows” 设为所有外部贡献者均需批准；Runner 运行在专用非管理员账户（不登录个人浏览器、不存放本机发布凭据），建议独立虚拟机/机器。环境需 Git for Windows（`dtolnay/rust-toolchain` 需要 bash）、rustup、Visual Studio Build Tools（MSVC）并启用长路径。
2. 注册 Windows x64 Runner 并打标签 `pisper-windows`；workflow 只匹配 `[self-hosted, pisper-windows]`，不得改为托管标签。GitHub Secrets 配置 `TAURI_SIGNING_PRIVATE_KEY` 与 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；`GITHUB_TOKEN` 使用 `github.token`，不在 Runner 上存本机凭据文件。
3. 在 Actions 手动运行 `Release from self-hosted Windows`（`workflow_dispatch`，分支 `release`）：完整发布选 `stage=all`、`version=patch`（仅构建 Windows x64，其他平台停在上一版且不发 npm；移动 App 仍走 CI）；也可分别选 `stage=plan` / `stage=status`。
4. `build` 失败修好后用 `stage=build` 重跑，勿再选 `all`/`plan`；`publish` 失败用 `stage=publish` 重跑，均复用草稿计划且不跳过校验。

### 自托管 macOS（`pisper-macos`）与 Linux（`pisper-linux`）

1. 先在任一机器运行 `npm run release:local -- plan patch`，再分别在 Windows、`Release from self-hosted macOS` 和 `Release from self-hosted Linux` 中跑 `stage=build` 复用同一份草稿；三平台产物齐全后运行 `stage=publish` 并继续发 npm（macOS/Linux workflow 只提供 `build`/`status`/`publish`）。
2. macOS Runner 须为 Apple Silicon 并打标签 `pisper-macos`（沿用 `--allow-unsigned-mac`，不做 Apple 签名公证）；Linux Runner 须为 x64 并打标签 `pisper-linux`。两者均只匹配对应自托管标签，使用 `github.token` 与 Secrets 里的 Tauri 签名变量，不存本机凭据文件。

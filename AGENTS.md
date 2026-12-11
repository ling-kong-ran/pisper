# AGENTS.md

本文件是 Pisper 仓库的规则中枢。保留跨模块强制边界；具体环境、验证矩阵和专项设计以脚本、测试、CI 及实际代码为准。

## 先读与执行顺序

开始改动前必须：

1. 用到的路径、命令和测试入口以 `package.json`、相关 `Cargo.toml` 和实际目录为准，写进代码或回复前确认存在。
2. 涉及协议、存储、命令、权限或目录职责时，先定位契约来源及覆盖测试。
3. 声明本次验证范围及不运行的项目；完成后如实报告通过、失败、跳过和未执行项。
4. 检查目标目录是否有更具体的 `AGENTS.md`；文档与代码冲突时，以脚本、测试和 CI 为执行事实来源，并同步修正文档。

规则分级：

- **强制边界：** 安全、协议兼容、发布流程，以及“必须”“禁止”“不得”“只能”的要求。
- **默认建议：** “默认”“优先”“建议”“可以”“应”的组织方式；替代方案需说明职责、依赖方向与取舍。
- **迁移债务：** 新代码不得扩大偏差；优先治理本次涉及区域，不夹带全仓库重写。

## 项目与目录路由

Pisper 包含 React Web、Node.js Runtime、Tauri 2 桌面/移动壳和 Rust TUI。源码开发、验证和 SEA 构建以 Node.js 24 为基线；不要从 `engines` 推断完整 Runtime 支持范围。

| 路径 | 职责与边界 |
| --- | --- |
| `src/app/` | 启动、路由、Provider、导航与跨领域编排，不承载领域内部规则 |
| `src/features/<area>/` | 领域页面、模型、API、Store 与工具；跨 Feature 只通过明确公共接口协作 |
| `src/components/ui/` | 无业务语义的基础组件，不得依赖 Feature |
| `src/components/app/` | 应用级通用组合组件，通过参数、回调和插槽接收业务数据 |
| `src/lib/`、`src/hooks/` | 无业务语义的工具、HTTP 客户端、平台适配与 Hook，不反向依赖 Feature |
| `src/stores/`、`src/types/` | 无单一领域归属的客户端状态和类型 |
| `src/locales/{zh-CN,en-US}/` | 双语翻译资源 |
| `runtime/http/` | 请求校验、权限、服务调用、SSE 编排与响应，不拥有领域规则 |
| `runtime/services/` | 领域规则、状态机、持久化、Repository 与迁移 |
| `runtime/runtime/` | Pi 引擎与领域服务的窄接口装配 |
| `runtime/tools/app/` | 应用级代理工具；经既有入口注册，不耦合整个 Runtime |
| `runtime/tests/` | Runtime、协议、前端纯逻辑、构建与源码守卫测试 |
| `shared/` | 确需跨客户端或 Runtime 复用的环境中立协议、数据与纯逻辑 |
| `src-tauri/` | Tauri 命令注册、桌面桥接、更新器与平台接线 |
| `src-tui/` | Rust TUI 入口、渲染与终端交互 |
| `crates/` | 确有独立边界的 Rust 库与平台适配 |
| `scripts/` | 构建、发布、开发工具与迁移入口，不承载产品领域规则 |
| `packages/pisper/` | npm 安装器、启动器与发布源码清单 |
| `docs/` | GitHub Pages 官网（`index.html`、`guide`、`changelog`、`privacy`、`support` 等页面及其 css/js，`shots/` 下只放主页引用的截图，`web/*.webp` 用于展示，部分配 PNG 原图供点开查看；`promo/` 下为主页宣传片、对外发布用的更新视频及封面）、移动端更新器与发布流程读取的 `latest-app.json`、README 与官网共用的品牌图；不存放官网用不到的截图、开发文档或规格文字稿 |
| `.github/readme/` | README 配图，由 `npm run readme:images` 从 `docs/shots` 合成；换了官网截图后重跑，不手工修改 |
| `dist/`、`release/` | 构建和打包产物，不手工维护 |

路径别名：`@/*` → `src/*`，`@shared/*` → `shared/*`。业务所有权优先于复用次数；多个调用方不自动意味着应提升为全局模块。

## 核心开发边界

### 结构与依赖

- 模块按业务边界、共同变化原因、依赖方向和可测试性组织，不按固定行数机械拆分。
- 基础组件不依赖 Feature；跨 Feature 不访问内部实现；不得新增循环依赖。
- 公共入口不无选择导出内部实现，不引入重型依赖或初始化副作用；纯类型使用 `export type`。
- 拆分或合并须明确状态所有者、生命周期和窄接口，不以移动文件或搬移共享 `this` 冒充解耦。
- 第三方同步目录与业务代码隔离；生成文件通过生成源和脚本维护。
- 新文件遵循现有命名：组件 `PascalCase.tsx`、Hook `useXxx.ts`、Store `xxx-store.ts`、前端模块 `kebab-case.ts`、脚本/共享模块 `kebab-case.mjs`、Rust 模块 `snake_case.rs`。
- 代码注释默认使用中文并解释“为什么”；上游、生成文件和公共 API 可沿用既有语言。

### 前端

- 使用严格 TypeScript、`@/` 别名、Tailwind 与 shadcn/ui；`src/**` 禁止相对父级导入。
- 不向 `src/index.css` 添加页面、功能或控件级语义类；优先组合基础组件和工具类。
- 用户可见文案使用可静态检查的 i18n 键，`zh-CN` 与 `en-US` 必须同步。
- 保留 `vite.config.ts` 的 `build.target: 'safari16'` 和构建链中的 `scripts/check-dist-compat.mjs`，不得改成 `safari15`。
- 持久化页面状态使用 `src/lib/page-state-storage.ts`，新键登记到 `shared/browser-preferences.mjs`；不得新增仅写 `localStorage` 的偏好。
- 页面和展示组件不得直接拼接业务 API 或调用 `fetch`；由领域 API 模块复用统一 HTTP 客户端。
- 新交互须支持键盘、焦点管理、语义标签及加载、空数据、错误和禁用状态。

### 组件与样式

- 优先使用 shadcn 组件：基础控件在 `src/components/ui/`（`components.json`，风格 `radix-nova`）。缺少的组件先从注册表添加：官方用 `npx shadcn add <组件>`；第三方注册表先在 `components.json` 的 `registries` 登记，再 `npx shadcn add @<注册表>/<组件>`。不得手写已有组件的替代品（下拉、滑条、菜单、弹层、对话框、开关、分段控件等）。
- `src/components/ui/` 里的组件可以修改，但只改 token、默认尺寸和变体，不加业务语义。外观要变就改这里的默认值，让全站一起变；调用方只给宽度和布局，不逐处覆盖高度、内边距、圆角或弹出位置。
- 下拉框只用下面几种：纯文字选项用 `AppSelect`；选项带图标、色块等内容时直接组合 `ui/select`；芯片触发的单选或命令菜单用 `DropdownMenu`；可搜索的长列表用 `Popover` + `Command`。不得使用原生 `<select>`（`AppSelect` 的触屏降级除外），不得用透明叠层伪装下拉框。
- 滑条只用 `ui/slider`；分档滑条加 `showSteps`，或用 `src/components/app/LevelSlider.tsx`。
- 文本、数字、时间、密码字段用 `ui/input` / `ui/textarea`，带图标或内嵌按钮的字段用 `InputGroup`；复选用 `ui/checkbox`，设置类开关用 `ui/switch`。原生 `<input>` 只留给文件选择、视觉隐藏的单选和取色器。
- 切换视图面板用 `Tabs`，互斥选项用 `SegmentedControl`；两者外观相同，调用方不覆盖成铺满整行或别的样子。
- 面板、检查器、对话框里的空状态用 `InlineEmptyState compact`；整页空状态用 `PageState`。
- 控件尺寸按规格 v2：按钮、输入框、下拉框 32px（小号 28），窄屏与触屏 44px。44 指触控范围：手机输入框工具行看得见的是 36 的圆 / 胶囊，透明 `::after` 把触控范围扩到 44（`COMPOSER_PHONE_TARGET_CLASSES`）。
- 同一个控件在多个页面出现时（例如输入框的模型芯片）必须复用同一组件，经 Feature 公共接口导出，不得复制一份再改样式。
- 新界面和改到的旧界面都按现行样式（规格 v2 与 `src/components/ui/` 的现行组件）；改动涉及的旧面板顺手迁到现行组件。
- 守卫测试在 `runtime/tests/legacy-ui-retirement.test.mjs`，新规则同时补守卫。

### Runtime、协议与共享层

- Runtime 使用 ESM `.mjs`；API 处理器放在 `runtime/http/`，领域逻辑放在 `runtime/services/`，Pi 接线放在 `runtime/runtime/`。
- 外部输入先按不可信 `unknown` 校验、归一化和限制长度，再进入业务层；不得用断言掩盖非法数据。
- HTTP/SSE、存储和原生桥接字段、状态、错误码及终止事件保持稳定；变更优先向后兼容，并补契约或迁移测试。
- Runtime 输出必须是严格有效的 JSON/UTF-8，同时兼容 `JSON.parse` 和 `serde_json`。
- 公共协议改动须评估 Web、TUI 和受影响原生客户端，不得只验证单一客户端。
- 新工具在 `runtime/tools/app/` 按既有 `defineTool()` 模式实现并经入口注册，不绕过审批或耦合整个 Runtime。
- 未完成能力通过 capability 和结构化 `unsupported` 暴露，不以空数据或简化结果伪装成功。
- `shared/` 不依赖 DOM、React、Node 专属 API 或原生接口；公共接口变化时同步 `.d.mts` 和 `tsconfig.jscheck.json` 覆盖。
- 配置在单一入口解析与校验；持久化沿用原子写入、权限和迁移机制。

### 状态、异步与资源

- 同一远程实体只能有一个权威数据所有者；草稿和派生数据须明确提交、回滚及失效规则。
- 请求、SSE、Worker、定时器、音频和事件监听须明确所有者、取消与清理路径；模块导入不得隐式启动长期副作用。
- 异步任务不得遗留未处理 Promise、异常或后台任务；处理重复启动、超时、重试、乱序响应和取消。
- 新增或升级依赖须同步锁文件并在变更说明中记录原因；资源、模型和二进制须记录来源、版本、许可证、摘要与打包路径。
- 用户可见行为、命令、配置、协议、存储或目录边界变化时，同步测试、帮助文本、文档和必要发布说明。

### 安全与平台红线

- 不得提交密钥、`release/` 产物、`src-tauri/binaries/`、`.pisper/` 用户代理状态或真实个人数据。
- 外部命令使用参数数组和允许的可执行文件，禁止拼接未校验的 Shell 字符串；文件操作限制在授权目录并防路径穿越。
- HTML、Markdown、图片和远程 URL 沿用清洗、白名单与安全引用机制，不为显示内容放宽 CSP。
- 日志、错误、遥测和测试输出不得包含凭据、Cookie、私钥、完整个人路径或用户会话内容。
- 桌面端只能使用 Tauri + Node SEA；不得引入 Electron。
- 跨端共享规则须评估桌面、Android、iOS；平台能力集中判断，不支持时明确返回 `unsupported`。
- 语音模型等共享 catalog 不得擅自增加平台专属副本或改变语义。
- 缺少平台、设备或签名环境时明确报告未验证项，不得把浏览器模拟或他人待执行验收写成已通过。

## 常用命令

完整命令以 `package.json` 的 `scripts` 为准；只引用实际存在的入口。

```bash
npm ci                       # 可复现安装；仓库只使用 npm 和 package-lock.json
npm run dev                  # Vite 中间件，默认 127.0.0.1:5173，提供 Web 与 API
npm run build                # 前端构建、体积预算与 Safari 兼容检查
npm run preview              # 通过生产服务器提供已构建资源
npm run check                # 类型、lint、i18n、格式和启动闸门
npm test                     # runtime/tests/*.test.mjs 全部测试
npm run test:ui              # UI 冒烟；其他 test:*:ui 按影响范围选择
npm run sidecar:sea          # 构建 Node SEA 并准备 Runtime 闭包
npm run sidecar:sea:smoke    # 验证暂存的 SEA、Runtime 和 API
npm run tui:check            # TUI cargo check
npm run tui:test             # TUI cargo test
npm run desktop:webview:build
npm run npm:pack:check
npm run build:android
npm run build:ios
npm run release -- patch     # 本机发布，也可传 minor、major 或明确版本号（需要 gh）
git push origin release:refs/tags/release-patch   # 推触发标签在 CI 里发布，同样可用 release-minor / release-major / release-X.Y.Z
git push origin release:refs/tags/self-release-patch   # 托管额度用尽时：全程在自托管 Runner 上发布，后缀同上
npm run release:local -- plan patch   # Actions 额度用尽时本机发布，步骤见“发布与协作”的本机发布
```

开发 Web 由 `runtime/index.mjs` 嵌入 Vite 中间件；桌面端为 Tauri 壳 → `pisper-sidecar`（Node SEA）→ `sidecar-runtime/`。

## 测试与验证

按改动范围选择检查：

- TypeScript/界面：受影响范围的类型、lint、i18n；跨区域或构建配置运行 `npm run check`。
- Runtime/工具/路由：相关 `runtime/tests/` 测试；公共线协议还须验证 Web、TUI 与契约。
- TUI、Tauri、SEA、npm、Android、iOS：执行对应格式、检查、测试、构建及设备验收。
- 纯文档：检查差异、本地链接、命令引用、规则一致性和 `git diff --check`，不机械运行全量构建。
- 新测试必须接入实际执行入口与 CI；优先扩展已有测试，不引入第二套测试框架。
- 测试不依赖真实凭据、个人目录或外部网络；先停止任务再清理环境，不用任意等待掩盖竞态。
- 失败时区分回归、环境、时序和过时断言；不得跳过检查、删除行为保护或虚报通过。
- Rust 按改动范围运行 `cargo fmt`、`cargo check`、`cargo test` 和 `clippy`；避免无理由的 `unwrap()`、`expect()` 和 `unsafe`。

## 发布与协作

- 常规发布使用 GitHub 官方托管 Runner，走 `release-*` 标签入口。托管额度不足时才改用 `self-release-*`。手动补发移动 App 时遵循同一规则，只有额度不足才勾选 `self_hosted`。

- 发布只包含实质性行为、产物、安全或兼容性变更；纯文档、格式化和版本记账不单独创建版本。
- 发布以 `scripts/release.mjs`、`scripts/release-policy.mjs` 和 GitHub Actions 为准；不得绕过脚本手改版本、建标签或重复发布。
- 触发标签 `release-<patch|minor|major|X.Y.Z>` 只是入口：`.github/workflows/release-tag.yml` 在 CI 里执行同一个 `npm run release`，用后即删；它必须指向 release 分支最新提交。版本标签（`v*`、`tui-v*`、`runtime-v*`、`app-v*`、`npm-v*`）只由发布 workflow 或本机发布脚本 `scripts/release-local.mjs` 在产物验证后创建，不得手动推送。
- 自托管标签发布（Actions 托管额度用尽、三台自托管 Runner 都在线时首选）：推 `self-release-<patch|minor|major|X.Y.Z>`，`.github/workflows/release-self-hosted-tag.yml` 只用自托管 Runner，依次执行：Linux 上 `release:local -- plan`（发布前检查、建草稿）→ 调用 Windows、macOS、Linux 三个自托管 workflow 的 `stage=build` → 调用 Linux workflow 的 `stage=publish` → 有 App 变更时再调用 `release-app.yml`。
  - 触发标签同样用后即删，必须指向 release 最新提交；与 `release-*` 共用并发组，两条路径不会同时跑。
  - 发 npm 需要仓库 Secret `NPM_TOKEN`（自托管 Runner 用不了 npm 的可信发布）；没有时 plan 加 `--no-npm`，这次只发 Desktop、TUI、Runtime 和 App。
  - 中途失败时修好后手动运行对应自托管 workflow 的 `stage=build` 或 `stage=publish` 续跑，不要再推标签：草稿里已有计划，plan 会拒绝再建一份。App 失败时手动运行 `release-app.yml`。
- 本机发布（`scripts/release-local.mjs`，Actions 额度用尽时用）：
  1. 任一台机器在 release 分支、干净工作区上运行 `npm run release:local -- plan patch`（或 `minor`、`major`、`X.Y.Z`）。它跑发布前检查，并为每个要发的版本建一个 GitHub 草稿 Release，草稿里存着计划。暂时没有某个平台的构建机时加 `--platforms=windows,darwin`：跳过的平台在组件更新里停在上一版，这次也不发 npm。
  2. 计划里的每个平台各在一台机器上检出 plan 打印的提交，运行 `npm run release:local -- build`。它构建本平台产物、签名并上传到草稿；重跑会覆盖上一次上传的同名产物。
  3. 用 `npm run release:local -- status` 确认各平台都已上传，再在任一台运行 `npm run release:local -- publish`：校验产物，提交版本号、打版本标签并推送，发布草稿，最后发 npm。推送前出错会撤销本地版本提交和标签；推送后出错（发布草稿或 npm 时）重跑 publish 会跳过提交和推送，从断点继续。计划文件在全部发完后才删除。
  - 从 plan 到 publish 之间冻结 release 分支。移动 App 仍只走 CI。
  - 本机发布凭据只放在不入库的 `~/.config/pisper-release/env`（或 `PISPER_RELEASE_ENV` 指定的文件），每行一个 `KEY=VALUE`：`GITHUB_TOKEN`、`TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；发 npm 时加 `NPM_TOKEN`；macOS 打桌面包时加 `APPLE_*` 签名与公证变量。
- 自托管 Windows 发布（Actions 托管额度用尽，且已有 Windows x64 构建机时）：
  1. 仓库是公开的，任何 fork PR 都能加一个 `runs-on: [self-hosted, pisper-windows]` 的 workflow 在这台机器上执行代码。注册 Runner 前必须在 Settings → Actions 把 “Fork pull request workflows” 设为所有外部贡献者都需批准；Runner 用专用的非管理员 Windows 账户运行，不用登录着个人浏览器或存有本机发布凭据的账户，最好放在单独的虚拟机或机器上。机器需要 Git for Windows（`dtolnay/rust-toolchain` 的步骤用 bash）、rustup、Visual Studio Build Tools（MSVC）并开启长路径支持。
  2. 在仓库或组织的 Actions Runner 设置中注册 Windows x64 Runner，并添加自定义标签 `pisper-windows`；workflow 只匹配 `[self-hosted, pisper-windows]`，不得改成 GitHub 托管标签。GitHub Secrets 配置 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，由 build 步骤注入；`GITHUB_TOKEN` 使用 `github.token`，无需在这台机器上保存本机发布凭据文件。
  3. 在 Actions 手动运行 `Release from self-hosted Windows`（只支持 `workflow_dispatch`），选择 release 分支。完整发布用 `stage=all`、`version=patch`，依次执行 `npm ci`、`npm run release:local -- plan patch --platforms=windows`、`build`（plan 可能刚升级 Pi 依赖，build 自己重新 `npm ci`）、`status`、`publish`；也可用 `stage=plan` 只建草稿、`stage=status` 只检查资产。
  4. plan 已建草稿而 build 失败时，修复后用 `stage=build` 重跑，不要再次选择 all/plan；publish 失败（推送前或推送后都可以）时用 `stage=publish` 重跑。两者都复用草稿里的现有计划，不自动删除草稿，也不跳过检查或资产校验。
  - 这条路径只构建 Windows x64，其他平台停在上一版且不发 npm；移动 App 仍只走 CI。plan 到 publish 之间同样冻结 release 分支。
- 自托管 macOS 与 Linux 发布（需要与 Windows 同一个版本时）：
  1. 先在任一台机器运行 `npm run release:local -- plan patch`，再分别用 Windows、`Release from self-hosted macOS` 和 `Release from self-hosted Linux` workflow 的 `stage=build` 复用这份草稿。macOS 与 Linux workflow 只提供 `build/status/publish`，不单独创建计划；三平台产物齐全后再执行 `stage=publish`，由本机发布脚本继续发 npm。
  2. macOS Runner 必须是 Apple Silicon 并添加自定义标签 `pisper-macos`，workflow 只匹配 `[self-hosted, pisper-macos]`；Linux Runner 必须是 x64 并添加自定义标签 `pisper-linux`，workflow 只匹配 `[self-hosted, pisper-linux]`。两者都不得改成 GitHub 托管标签。GitHub Secrets 配置 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，仅由 build 步骤注入；Mac 应用沿用 `--allow-unsigned-mac`，不做 Apple 开发者签名和公证。`GITHUB_TOKEN` 使用 `github.token`，不在 Runner 上保存本机发布凭据文件。
- 发布前检查分支、工作区、标签和渠道实际变更；工作流运行期间冻结发布分支，失败先查日志与远端状态。
- 分支集成禁止 `git merge` 和 merge commit，只用 `git rebase` 或 `git cherry-pick`；共享/发布分支禁止强制推送和改写他人提交。
- 提交后必须尽快 rebase 到最新的 release 并合入：只留在本地或功能分支上的提交没有人能看到，也不会被检查。合入前先取最新的 release，确认没有别人的新提交被覆盖。`.github/workflows/branch-pr.yml` 是手动入口，可把所选分支对齐 release 并开 PR（需要先在仓库设置里允许 Actions 创建 PR）。
- 变更说明包含目的、范围、验证、风险、迁移与回滚；不夹带无关格式化、重命名或目录搬迁。
- 使用子代理时：子代理运行限定测试，集成者运行完整检查；重构子代理不得修改源码守卫。

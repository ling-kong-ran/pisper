# AGENTS.md

Pisper 仓库规则中枢（常驻上下文）。仅保留跨模块强制红线与领域文档索引；改动对应区域前先按需阅读下表专题规范，具体脚本与测试以 `package.json`、`Cargo.toml` 和 CI 为准。

## 领域规范索引（按需阅读）

- **前端、组件与样式**：[src/README.frontend.md](src/README.frontend.md)（目录边界、TS/i18n/Safari 16、页面状态持久化、shadcn 控件映射与 v2 尺寸）
- **Runtime、协议与跨端**：[runtime/README.runtime.md](runtime/README.runtime.md)（分层、`unknown` 校验、JSON/UTF-8、`defineTool()`、`shared/` 边界、异步清理与 Rust 约定）
- **发布与自托管 Runner**：[scripts/README.release.md](scripts/README.release.md)（`release-*` / `self-release-*` / `release-local` 流程、凭据与三平台自托管 Runner 安全配置）

## 改动前前提与规则分级

1. 用到的路径、命令与测试入口先核对 `package.json`、`Cargo.toml` 与实际目录。
2. 涉及协议、存储、命令、权限或目录边界时，先定位契约来源与覆盖测试。
3. 声明验证范围与不运行项，完成后如实报告通过、失败、跳过与未执行项。
4. 检查目标目录是否有更具体的 `AGENTS.md`；文档与代码冲突时以脚本/测试/CI 为准并同步修正文档。

- **强制边界**：安全、协议兼容、发布流程及“必须/禁止/不得/只能”条款。
- **默认建议**：“默认/优先/建议/应”条款；替代方案须说明职责、依赖方向与取舍。
- **迁移债务**：新代码不扩大偏差，优先治理涉及区域，不夹带全仓库重写。

## 基线与全局红线

- 技术栈：React Web + Node.js Runtime（开发/验证/SEA 以 Node.js 24 为基线；仅用 `npm` 与 `package-lock.json`）+ Tauri 2（桌面/移动）+ Rust TUI。别名：`@/*` → `src/*`，`@shared/*` → `shared/*`。代码注释默认中文解释“为什么”。
- **产物与官网目录**：`dist/`、`release/` 不手工维护；`docs/` 仅放 GitHub Pages 官网资产与 `latest-app.json`（不放开发文档）；`.github/readme/` 由 `npm run readme:images` 生成，不手改。
- **安全红线**：不得提交密钥、`release/`、`src-tauri/binaries/`、`.pisper/` 或个人数据；外部命令用参数数组与允许可执行文件，防路径穿越；HTML/Markdown/远程 URL 沿用清洗与白名单，不放宽 CSP；日志/错误/测试脱敏。
- **平台红线**：桌面端只能用 Tauri + Node SEA（禁 Electron）；缺失设备/签名环境时如实报告未验证项，不虚报通过。
- **协作与发布红线**：仅实质性变更发版，禁止绕过发布脚本手改版本或手动推版本标签；发布期间冻结 `release` 分支；分支集成禁止 `git merge` 与 merge commit（只用 `git rebase` 或 `git cherry-pick`），禁止强制推送或改写共享分支他人提交；变更说明含目的、范围、验证、风险、迁移与回滚；重构子代理不得改源码守卫。

## 常用验证命令

```bash
npm run check | npm run build | npm test | npm run test:ui
npm run sidecar:sea && npm run sidecar:sea:smoke
npm run tui:check && npm run tui:test
```

按改动范围选跑：前端/跨区跑 `npm run check` 与 `npm run build`；Runtime/工具/协议跑相关 `runtime/tests/` 并核对 Web/TUI 契约；纯文档查差异、链接与 `git diff --check`。新测试接入既有入口与 CI，不引入第二套框架、不依赖真实凭据或外网、不跳过检查或删保护。

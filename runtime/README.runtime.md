# Runtime、协议、共享层与跨端规范

本文件承载从根目录 `AGENTS.md` 拆出的 Runtime、协议与跨端边界；修改 `runtime/`、`shared/`、`src-tauri/`、`src-tui/` 时按需阅读。

## 目录职责

| 路径                                | 职责与边界                                                 |
| ----------------------------------- | ---------------------------------------------------------- |
| `runtime/http/`                     | 校验、权限、服务调用、SSE 编排与响应，不拥有领域规则       |
| `runtime/services/`                 | 领域规则、状态机、持久化、Repository 与迁移                |
| `runtime/runtime/`                  | Pi 引擎与领域服务的窄接口装配                              |
| `runtime/tools/app/`                | 应用级代理工具，经既有入口注册，不耦合整个 Runtime         |
| `runtime/tests/`                    | Runtime、协议、前端纯逻辑、构建与源码守卫测试              |
| `shared/`                           | 环境中立协议、数据与纯逻辑，不依赖 DOM/React/Node/原生 API |
| `src-tauri/`、`src-tui/`、`crates/` | Tauri 壳与桥接、Rust TUI、独立 Rust 库                     |

- 模块命名：Runtime/脚本/共享模块用 ESM `kebab-case.mjs`，Rust 用 `snake_case.rs`；源码开发、验证与 SEA 以 **Node.js 24** 为基线。

## 协议、工具与共享层边界

- **外部输入校验**：先按不可信 `unknown` 校验、归一化并限长，再进入业务层；不得用类型断言掩盖非法数据。
- **向后兼容与序列化**：HTTP/SSE、存储与原生桥接字段、状态、错误码及终止事件保持向后兼容并补契约/迁移测试；输出必须是严格有效的 JSON/UTF-8（同时兼容 `JSON.parse` 与 `serde_json`）；公共协议改动须兼顾 Web、TUI 与受影响原生客户端。
- **代理工具**：新工具在 `runtime/tools/app/` 按 `defineTool()` 实现并经既有入口注册，不得绕过审批或耦合整个 Runtime；未完成能力通过 capability 与结构化 `unsupported` 暴露，不以空数据伪装成功。
- **`shared/` 契约**：公共接口变化须同步 `.d.mts` 与 `tsconfig.jscheck.json` 覆盖；配置在单一入口解析校验；持久化沿用原子写入、权限与迁移机制。

## 状态、异步、资源与跨端

- 同一远程实体只能有一个权威所有者；草稿与派生数据须明确提交、回滚与失效规则。
- 请求、SSE、Worker、定时器、音频和事件监听须有明确所有者、取消与清理路径；模块导入不得隐式启动长期副作用；妥善处理重复启动、超时、重试、乱序与取消。
- 新增或升级依赖须同步 `package-lock.json` 并说明原因；资源、模型与二进制须记录来源、版本、许可证、摘要与打包路径。
- 跨端共享规则须评估桌面、Android、iOS；平台能力集中判断，不支持时返回结构化 `unsupported`；语音模型等共享 catalog 不得擅自建平台副本或改语义。
- Rust 按改动范围跑 `cargo fmt`、`cargo check`、`cargo test`、`clippy`；避免无理由 `unwrap()`、`expect()`、`unsafe`。

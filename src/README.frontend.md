# 前端、组件与样式规范

本文件承载从根目录 `AGENTS.md` 拆出的前端与 UI 规范；修改 `src/` 或样式时按需阅读。

## 目录职责与依赖边界

| 路径                         | 职责与边界                                                         |
| ---------------------------- | ------------------------------------------------------------------ |
| `src/app/`                   | 启动、路由、Provider、导航与跨领域编排，不承载领域内部规则         |
| `src/features/<area>/`       | 领域页面、模型、API、Store 与工具；跨 Feature 仅经明确公共入口协作 |
| `src/components/ui/`         | 无业务语义的基础组件，不得依赖 Feature                             |
| `src/components/app/`        | 应用级组合组件，通过参数、回调与插槽接收业务数据                   |
| `src/lib/`、`src/hooks/`     | 无业务语义的工具、HTTP 客户端、平台适配与 Hook，不反向依赖 Feature |
| `src/stores/`、`src/types/`  | 跨领域客户端状态与类型                                             |
| `src/locales/{zh-CN,en-US}/` | 双语翻译资源（必须同步）                                           |

- 路径别名：`@/*` → `src/*`，`@shared/*` → `shared/*`；`src/**` **禁止相对父级导入**。
- 命名：组件 `PascalCase.tsx`、Hook `useXxx.ts`、Store `xxx-store.ts`、模块 `kebab-case.ts`。
- 业务所有权优先于复用次数；不得新增循环依赖；公共入口不无选择导出内部实现、不引入重型依赖或初始化副作用；纯类型用 `export type`。

## 前端强制约束

- 严格 TypeScript、Tailwind 与 shadcn/ui；不得向 `src/index.css` 新增页面、功能或控件级语义类。
- 用户可见文案必须使用可静态检查的 i18n 键并同步 `zh-CN` / `en-US`（由 `npm run i18n:check` 校验）。
- 保留 `vite.config.ts` 的 `build.target: 'safari16'` 与构建链中的 `scripts/check-dist-compat.mjs`，**不得改成 `safari15`**。
- 持久化页面状态必须用 `src/lib/page-state-storage.ts`，新键登记到 `shared/browser-preferences.mjs`；**不得新增仅写 `localStorage` 的偏好**。
- 页面和展示组件不得直接拼接业务 API 或调 `fetch`，由领域 API 模块复用统一 HTTP 客户端。
- 新交互须支持键盘操作、焦点管理、语义标签，以及加载、空数据、错误和禁用状态。
- HTML、Markdown、图片与远程 URL 沿用既有清洗、白名单与安全引用机制，不为显示内容放宽 CSP。

## 组件与样式（规格 v2）

- 基础控件优先使用 `src/components/ui/`（`components.json`，风格 `radix-nova`）：缺件先从注册表添加（官方 `npx shadcn add <组件>`；第三方先在 `components.json` 的 `registries` 登记再 `npx shadcn add @<注册表>/<组件>`），**禁止手写替代品**。
- `src/components/ui/` 只改 token、默认尺寸和变体，不加业务语义；调用方只控宽度和布局，不逐处覆盖高度、内边距、圆角或弹出位置。
- 统一控件映射：
  - **下拉**：纯文字 `AppSelect`；富选项（图标/色块）组合 `ui/select`；芯片触发单选或命令菜单 `DropdownMenu`；可搜索长列表 `Popover` + `Command`（禁原生 `<select>`，`AppSelect` 触屏降级除外；禁透明叠层伪装）。
  - **滑条**：`ui/slider`（分档加 `showSteps` 或 `src/components/app/LevelSlider.tsx`）。
  - **表单输入**：`ui/input`、`ui/textarea`、`InputGroup`；复选 `ui/checkbox`；开关 `ui/switch`（原生 `<input>` 仅留文件选择、视觉隐藏单选和取色器）。
  - **切换与空态**：视图面板 `Tabs`、互斥选项 `SegmentedControl`（不覆盖成铺满整行）；局部空态 `InlineEmptyState compact`，整页 `PageState`。
- 控件尺寸：按钮/输入/下拉常规 `32px`（小号 `28px`），窄屏/触屏 `44px`（手机输入栏视觉 `36px`，经 `COMPOSER_PHONE_TARGET_CLASSES` 的透明 `::after` 扩到 `44px`）。
- 跨页复用同一控件须经 Feature 公共入口导出，不得复制一份再改样式；改到的旧面板顺手迁到现行组件。
- 守卫测试在 `runtime/tests/legacy-ui-retirement.test.mjs`，新规则同步补守卫。

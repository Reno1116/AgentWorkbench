# AgentDialogue Workbench 设计规范（macOS 深色 · Tailwind v4 + shadcn）

> 本文档为 Workbench 前端（`web/src/`）的唯一设计事实来源。后续 M3/M4 及所有扩展功能必须严格遵守本规范，禁止再发明新的色值、字号或独立卡片变体。

## 1. 视觉方向与核心原则
- **定位**：macOS 原生桌面工作台风格的深色多模型协作端（克制、紧凑、高信息密度、低视觉噪音）。
- **默认主题**：暖/中性深色主视觉；所有页面、抽屉、弹窗统一使用本规范语义 Token。
- **Tailwind v4 层级铁律**：所有全局基础重置必须放在 `@layer base` 中，禁止在无 `@layer` 的顶层样式中对 `button`/`input`/`h1`/`p` 等元素设置 `margin`/`padding`，以免覆盖 Tailwind 工具类。

## 2. 颜色与材质 Token（`web/src/styles/tokens.css` `@theme`）
| Token | 色值 | 用途 |
|---|---|---|
| `--color-win` | `#17171a` | 顶栏 Toolbar、窗口底色 |
| `--color-sidebar` | `#1c1c1f` | 左侧 Sidebar（比窗口亮半档，模拟 vibrancy） |
| `--color-canvas` | `#212125` | 中间主阅读区画布 |
| `--color-raised` | `#26262b` | 卡片、抽屉面、弹窗、浮层 |
| `--color-sunken` | `#131316` | 输入框、代码块、Diff 区域 |
| `--color-hover` | `#ffffff0f` | 悬停底色（6% 白） |
| `--color-active` | `#ffffff1a` | 选中底色（10% 白） |
| `--color-line` | `#ffffff1f` | 面板与组件 1px 分隔线（相邻面板只允许一条线，禁止双描边） |
| `--color-line-hi` | `#ffffff14` | 浮层/卡片顶部 1px 内高光（`inset 0 1px 0`） |
| `--color-t1` / `--color-t2` / `--color-t3` | `#ececef` / `#a8a8b1` / `#73737d` | 主文字 / 次文字 / 弱提示与占位 |
| `--color-accent` / `--color-accent-hi` / `--color-accent-soft` | `#0a84ff` / `#409cff` / `#0a84ff29` | 唯一强调色（仅用于主按钮、焦点环、选中态，屏幕占比 <5%） |
| `--color-ok` / `--color-warn` / `--color-danger` / `--color-info` | `#30d158` / `#ffd60a` / `#ff453a` / `#64d2ff` | 状态色（仅做 6px 圆点或小字，禁止大面积色块平铺） |

## 3. 排版阶梯（严格 5 档，禁止第 6 档）
- **字体栈**：`--font-sans`（macOS SF Pro / Windows Segoe UI Variable / PingFang SC / Microsoft YaHei UI）；`--font-mono`（SF Mono / JetBrains Mono / Consolas）。
- **数字**：所有计数、额度、时间、Diff 行数统一 `tabular-nums`。
- **5 档字号**：
  - `title-lg`：`15px / 20px / 600`（房间名、抽屉标题）
  - `title-md`：`13px / 18px / 600`（分区标题、成员名、顶栏路径）
  - `title-sm`：`11px / 14px / 600 / tracking-[0.04em]`（侧栏分组标题）
  - `body`：`13px / 20px / 400`（一切正文、消息、表单、说明）
  - `caption`：`11px / 16px / 400`（时间戳、meta、计数、次级提示）

## 4. 间距、圆角与控件契约
- **间距**：4px 栅格（`4 / 8 / 12 / 16 / 20 / 24 / 32 / 48`）。
- **圆角**：`lg=12px`（弹窗/大卡片）、`md=8px`（输入框/按钮组/面板）、`sm=6px`（按钮/列表项/徽标），遵循嵌套递减。
- **控件高度**：严格收敛为 **3 档** —— `24px`（compact/sm）、`28px`（默认列表行/工具栏按钮）、`32px`（主按钮/标准表单输入）。
- **图标**：`lucide-react`，默认 `15px`、`strokeWidth={1.5}`、颜色 `t2`。
- **原语目录（`web/src/components/ui/`）**：
  - 纯 Tailwind + cva：`button`（含 Radix `Slot`）、`input`、`textarea`、`badge`、`card`、`separator`、`segmented`、`skeleton`、`progress`、`empty-state`
  - 原生 `<dialog>`：`dialog`（`showModal()` + `::backdrop`，用于建房、房间设置、工作台设置、删除确认）
  - 非模态 `<aside>`：`drawer`（右侧成员/额度与改动详情，覆盖式不挤压主区）
  - Radix（仅 3 个）：`tooltip`、`dropdown-menu`、`switch`
- **空态规范（IBM Carbon 模式）**：禁止到处写单句「暂无数据」；统一走 `EmptyState` 的 4 变体：`no-rooms`（引导新建）、`no-room-selected`（引导选择）、`no-messages`（无消息或筛选无结果，给明确下一步）、`error`（就地重试按钮）。

## 5. 布局与 M3 挂载位约定
- **1280×800**：双栏默认态（左栏 `240px`，主区内容列 `≥720px` 居中，顶栏 `44px`，右栏抽屉默认收起）。
- **760×900**：零横向滚动；侧栏与右栏均覆盖抽屉（`≤320px`）；接力运行态在主区顶部有紧凑状态条展示正在工作的成员。
- **M3 预留挂载位**：
  1. `TodoBar`（输入框上方吸底，高 `≤48px`，空闲收起高度 0）：统一承接开工确认、3 轮刹车、待确认 Diff、以及 M3 的审核中/打回/自动合入可回退。
  2. `Composer` 运行态 `data-mode="interject"`：预留 M3 实时插话视觉与按钮文案。
  3. 房间设置抽屉「流程」分组：收纳「自动开干」「仅主控读」及 M3 预留项（「自动审核」「小改动自动合入」，当前 `disabled` + M3 启用说明）。

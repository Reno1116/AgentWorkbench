# Workbench 前端设计速查

## 1. 视觉方向与外观双轨

采用雾蓝深色配色与紧凑布局。窗口、侧栏、画布、面板以明度区分，同一层只保留一条分隔线。强调色用于主操作、焦点和选中态，状态色用于短标签及局部浅底。

| 场景 | 决策 |
|---|---|
| UI 壳层 · 侧栏、顶栏、抽屉、弹窗、表单控件 | 使用 `web/src/styles/tokens.css` 的固定语义 token。外观设置禁止改变壳层的字号、颜色、尺寸或结构 |
| 阅读内容区 · 消息正文及署名、Markdown、代码块、消息输入正文 | `web/src/theme/appearance.ts` 通过 `--aw-fs-*` 与 `--aw-c-*` 注入用户设置。外观设置只改变量值，禁止改变组件结构 |
| 强调色 | 阅读区的链接和行内代码分别用 `--aw-c-link`、`--aw-c-inline-code`，行内代码背景用 `--aw-c-inline-code-bg`。壳层主操作、焦点和选中态固定使用 `--color-accent*` |

在仓库根目录运行 `npm --prefix web run gallery`，可打开开发态交互样板。先对照模型、消息和已读回执，再用顶部目录查看全部基础控件。样板只使用页面内的示例数据，刷新即重置。

## 2. Token 速查

| CSS 变量 | 值 | 用途 |
|---|---|---|
| `--color-win` / `--color-sidebar` / `--color-canvas` | `#0d1016` / `#101319` / `#13161d` | 窗口与顶栏 / 侧栏 / 阅读画布 |
| `--color-raised` / `--color-sunken` | `#1b202a` / `#131720` | 卡片、浮层 / 输入框、代码块 |
| `--color-hover` / `--color-active` | `#d0dfff0d` / `#abc6ff20` | 悬停 / 选中 |
| `--color-line` / `--color-line-hi` | `#d0ddff1a` / `#f5f8ff09` | 1px 分隔 / 内高光 |
| `--color-t1` / `--color-t2` / `--color-t3` | `#eff3fc` / `#b3bdd1` / `#8c97ad` | 主文字 / 次文字 / 弱提示与占位 |
| `--color-accent` / `--color-accent-hi` / `--color-accent-soft` | `#9abaff` / `#b6ceff` / `#82aaff1c` | 强调 / 高亮 / 浅底 |
| `--color-ok` / `--color-ok-soft` | `#6bd9b1` / `#43d79d1c` | 成功实色 / 浅底 |
| `--color-warn` / `--color-warn-soft` | `#f1c282` / `#ffb45f1a` | 警告实色 / 浅底 |
| `--color-danger` / `--color-danger-soft` | `#ff9096` / `#fb74821c` | 危险实色 / 浅底 |
| `--color-info` / `--color-info-soft` | `#92b8ff` / `#76a2ff1f` | 信息实色 / 浅底 |
| `--font-sans` | `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Noto Sans SC", sans-serif` | UI 字体 |
| `--font-mono` | `"SF Mono", "JetBrains Mono", ui-monospace, Consolas, monospace` | 代码及等宽文本 |
| `--radius-lg` / `--radius-md` / `--radius-sm` | `6px` / `5px` / `4px` | 弹窗与卡片 / 输入 / 按钮与微标 |
| `--space-1` 至 `--space-8` | `4 / 8 / 12 / 16 / 20 / 24 / 32 / 48px` | 间距 |
| `--size-dialog-sm` / `--size-dialog-md` / `--size-dialog-lg` | `400px` / `520px` / `720px` | 弹窗名义宽度，窄屏保留两侧各 16px |
| `--width-reading` | `840px` | 阅读列最大宽度 |
| `--shadow-pop` | `0 8px 24px rgb(0 0 0 / 35%)` | 浮层阴影 |
| `--shadow-dialog` | `0 24px 64px rgb(0 0 0 / 50%)` | 弹窗阴影 |

| Tailwind 类 / CSS 变量 | 字号 / 行高 / 字重 | 用途 |
|---|---|---|
| `text-title-lg` / `--text-title-lg` | `16px / 22px / 600` | 弹窗、抽屉和房间标题 |
| `text-title-md` / `--text-title-md` | `14px / 20px / 600` | 分区标题 |
| `text-title-sm` / `--text-title-sm` | `12px / 18px / 600`，字距 `.04em` | 紧凑分组标题 |
| `text-body` / `--text-body` | `13px / 20px / 400` | 壳层正文与控件 |
| `text-caption` / `--text-caption` | `12px / 18px / 400` | 时间与辅助说明 |

`app.css` 的 `.wb-*` 字号类统一引用 `tokens.css` 的字号、行高、字重与对应字距变量。

## 3. 模型标志与界面密度

| 使用位置 | 样式与实现 |
|---|---|
| 消息、头像设置 | `Avatar` 默认占 30 × 30 px。消息间距 12px，图标和内容间距 8px。消息旁不加第二条品牌色竖线 |
| 选择成员、模型设置、提及菜单、成员列表 | `<Avatar small />` 占 20 × 20 px。选中或悬停色作用于整行 |
| 已读回执 | 回执按钮内沿用小号头像，通过 `--avatar-size` 收到 16 × 16 px。展开明细显示成员名和账号类型 |
| 放大检查 | 样板提供 48px，用于检查轮廓和透明边缘。正式界面沿用对应位置的尺寸 |

- 所有入口复用 [Avatar](../web/src/components/Identity.tsx)。默认标志透明，保持比例，无底板、圆角裁切、额外描边或投影。品牌色只保留在图形内。图标是装饰，名称与账号类型由旁边的可见文字或控件的可访问名称提供。
- 用户上传的头像优先，保持原图和现有裁切规则。恢复默认时回到模型标志。公司号与个人号共用同一标志，用 `AccountBadge` 在名称旁标记 `gala` 和 `me`。
- [内置标志映射](../web/src/lib/avatars.ts) 先匹配成员 ID，再匹配供应商。Gala 网关使用[手写体 G](../web/src/assets/gala.svg)。Galax 的生图和视频创作入口、工作台标题和成员标志共用[渐变取景框、播放键与星芒](../web/src/assets/galax.svg)。Claude、Codex 的公司账号保留各自的模型标志。
- 尚无专属标志的渠道回退到通用成员符号。新标志要在画布、侧栏、面板三种背景验收。旧房间只保留成员 ID 时，历史消息、已读回执、成员列表与房间设置仍传入该 ID，保留内置标志和“已移除”等状态提示。
- 紧凑布局保留按钮、输入框既有高度与操作热区，收紧信息间距、圆角和分隔线。阅读字号仍由用户外观设置控制。

## 4. 原语选用决策

原语位于 `web/src/components/ui/`。

| 场景 | 选用 |
|---|---|
| 操作 | `Button` 的 `primary`、`secondary`（默认）、`ghost`、`danger`、`outline`。尺寸 `sm` 24px、`md` 28px（默认）、`lg` 32px、`icon` 28px 方形。图标按钮需提供可访问名称 |
| 表单 | 单行用 `Input`，多行用 `Textarea`，二元开关用 `Switch`，少量平行选项用 `Segmented` |
| 表单下拉 | 用原生 `Select` 选择表单值，默认 `md` 32px，紧凑场景用 `sm` 28px |
| 字段标签与反馈 | 用 `Field` 组合标签、控件和提示，错误优先显示。用 `htmlFor` 关联控件 ID，控件用 `aria-describedby` 引用当前生效的 `{id}-hint` 或 `{id}-error`，并自行设置必填和无效状态 |
| 设置分组 | 用 `SettingsSection / SettingsRow` 归组相关设置，控件放右栏，复合控件放行内下方全宽区 |
| 面板内可折叠分组 | 用 `CollapsibleCard`，默认展开，收起时显示 `summary` 并卸载正文。需保留正文状态时用 `keepMounted`。独立操作放在 `action`，不要嵌入标题按钮。跨房间记忆用固定的 `storageKey`（存入 `wb.card.<storageKey>`），受控时由 `open` 和 `onOpenChange` 管理。勿用于导航、分步表单或替代弹窗 |
| 列表项 | 用 `ListRow` 组合图标、主副标题和尾部内容。有 `onClick` 时整行是按钮，尾部只放静态内容。尾部需要独立交互时省略 `onClick` |
| 行内状态 | 用 `StatusPill` 显示简短状态，默认 `soft` 带浅底和状态点，`plain` 用于只需状态色的场景 |
| 浮层操作与提示 | 操作菜单用 `DropdownMenu`，悬停和聚焦提示用 `Tooltip` |
| 内容分组 | `Card` 承载一组相关内容，`Separator` 分隔相邻区域 |
| 状态与加载 | `Badge` 支持 `neutral / ok / warn / danger / info`，确定进度用 `Progress`，占位载入用 `Skeleton` |
| 空态 | `EmptyState` 用 `no-workspace`（FolderPlus）引导新建工作区、`no-rooms`（MessagesSquare）引导新建房间、`no-room-selected` 引导选择、`no-messages` 提示开始对话、`error` 提示重试 |
| 简短确认、删除或清除 | `Dialog size="sm"`，400px |
| 单列常规表单或模型详情 | `Dialog size="md"`，520px，默认档 |
| 多区域设置 | `Dialog size="lg"`，720px |
| 新弹窗结构 | `DialogHeader` 放标题（`text-title-lg`），`DialogBody` 放正文或表单（`text-body`），`DialogFooter` 放操作。头尾各在正文侧用一条 `border-line`，内距用 `--space-*` |
| 侧边详情与辅助操作 | `Drawer`，默认右侧，非模态覆盖 |
| 缺少模式级原语 | 停下提报原语需求。禁止在业务文件手写同类模式 |

## 5. 禁令与验收

- 业务样式使用语义变量。全局基础样式放入 `@layer base`，避免覆盖 Tailwind 工具类。
- `node tools/check-ui.mjs` 扫描 `web/src/components/**/*.tsx`（排除 `components/ui/`）、`web/src/App.tsx`、`web/src/theme/*.tsx`。阻断裸 HEX 色值、`text-[`、`w-[`、`rounded-[`、`bg-[#`、`shadow-[`、`border-[#`，以及原生 `button / input / select / textarea`。注释、URL 片段与文件上传输入按规则排除。
- `tools/ui-baseline.json` 按文件和规则记录存量次数。新文件从零开始，任一计数超过该文件对应基线即失败。存量清除后同步下调基线。
- 必须例外时，把带具体非空理由的 `// ui-allow: 理由` 放在违规同一行或紧邻上一行。门禁输出例外总数及各自文件、行号、理由。
- 新增或修改 `components/ui/` 原语、修改 `tokens.css`，须单独立项拍板。
- 开发态访问 `?gallery=1` 对照颜色、字号、控件及容器交互。执行 `node --test test/check-ui.test.mjs test/model-marks.test.mjs`、`npm --prefix web run build` 和 `node --test test/appearance.test.mjs` 复核。

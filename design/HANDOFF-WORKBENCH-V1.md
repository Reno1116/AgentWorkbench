# Handoff｜AgentDialogue 多模型可视化协作工作台（v1）

**交接日期**：2026-12-10（**M1 ~ M4 全部验收锁定**：主入口已切换至 `/`、旧前端与月球车已彻底下架）  
**当前状态**：
- **M1 + M1.5 + GLM API + Teamily 群聊 + M2 统一写入闭环 + macOS 深色 Tailwind v4/shadcn 翻新 + 自定义头像/名称 + Codex 席位合并**：验收锁定在 `4ca4002`。
- **M3（自动审核互评流转 + 小改动自动合入 + 实时插话）**：全部验收锁定（`73790fc` → `b55f6e3` → `e419d9e` → `387133d`）。
- **M4（切换主入口 `/` + 彻底下掉旧前端与月球车 + 双档视觉终验）**：全部验收锁定：
  - **M4-S1｜主入口切换与旧页/月球车下架**：`web/vite.config.ts` `base` 改为 `'/'`（产物目录 `public/workbench/` 保持隔离）；`lib/control/router.mjs` `serveWorkbench` 路径基线改为 `'/'`；`server.mjs` 将 `/`、`/index.html`、`/assets/*` 接入 Workbench，`/workbench` 与 `/workbench/*` 返回 308 永久重定向到 `/`（保留 query string），`/favicon.ico` 返回 204，保留 `/api/*` 全部兼容接口；彻底删除旧前端 11 个文件、`public/media/`（含月球车 mp4）与 `/media/` 路由、以及旧月球车冒烟脚本 `test/browser-smoke.mjs`；更新 `test/server.test.mjs` 与 `test/control-security.test.mjs`。经 DeepSeek 跨厂商盲审零阻断通过。
  - **M4-S2｜前端重建与双档视觉终验**：`npm --prefix web run build`（0 errors）生成 `base: '/'` 生产包，重启 `server.mjs`（`http://127.0.0.1:4520/`），浏览器实测 `/workbench/` → 308 重定向 `/`、0 控制台错误、0 HTTP 4xx/5xx、`/favicon.ico` 204、1280×800（顶栏 44px / 左栏 240px / 主阅读列 961px）与 760×900（零横向溢出与零横向滚动）全部通过。
- **当前验证基线**：主工作区全量后端单测 **212/212 PASS** + 控制面冒烟 **9/9 PASS** + 前端生产构建 `tsc --noEmit && vite build` **0 errors**。

---

## 1. 交接必填 5 项

1. **代码 commit 哈希**
   - 仓库：`d:\UGit\AgentDialogue`（分支 `main`）：
     - M3：`73790fc`（S0）→ `b55f6e3`（S1）→ `e419d9e`（S2）→ `387133d`（S3）→ `cf6e10a`（M3 交接）
     - M4：见本次 M4 提交（`feat(workbench): M4 switch root entry to / and retire legacy lunar rover UI`）
   - **重要工作区提醒**：
     - 同仓仍保留并行会话的未提交改动：① `pipeline/film_v3/` 与 `deliverables/avatars/`；② 另一会话的内置头像包改动（`web/src/assets/avatars/`、`web/src/lib/avatars.ts`、`Identity.tsx`、`MembersPanel.tsx`、`SettingsDialog.tsx`、`Composer.tsx` 第 172 行、`MessageRow.tsx`、`app.css` 及 `public/workbench/`）。M3/M4 所有提交均精确隔离，未混入上述并行改动。
2. **产物版本与路径**
   - 主入口地址：`http://127.0.0.1:4520/`（旧地址 `/workbench/` 自动 308 重定向至 `/`）
   - 后端控制面：`d:\UGit\AgentDialogue\lib\control\` + `d:\UGit\AgentDialogue\server.mjs`
   - 前端源码：`d:\UGit\AgentDialogue\web\src\`（遵循唯一规范 [design/DESIGN-WORKBENCH.md](DESIGN-WORKBENCH.md)）
   - 前端构建产物：`d:\UGit\AgentDialogue\public\workbench\`（已用 `base: '/'` 重建）
3. **已验项**
   - `node --test test/*.test.mjs` → **212/212 PASS**（`control-profiles` 偶发 Windows `ECONNRESET` 复跑 4/4 PASS）；
   - `node tools/control-smoke.mjs` → **9/9 PASS**；
   - `npm.cmd --prefix web run build` → **0 errors**；
   - 实时 HTTP 实测：`HEAD/GET /` 200 + CSP、`/workbench/` 308 → `/`、`/workbench?from=old` 308 → `/?from=old`、`HEAD/GET /favicon.ico` 204、`/app.js` & `/rover.js` & `/media/driving-loop.mp4` 404；
   - 浏览器双档终验（1280×800 & 760×900）：0 控制台报错、0 HTTP 失败、760×900 零横向溢出。
4. **待验项 / 后续可选事项**
   - **用户宿主机体验**：直接打开 `http://127.0.0.1:4520/` 终验（旧标签页 `/workbench/` 刷新会自动跳到 `/`）。
   - **后续轻量收尾（可选）**：待并行头像包会话提交后，统一锁定 `public/workbench/` 并同步更新 `README.md` / `web/README.md` 中的旧路径说明。
5. **宿主机实测负责人**
   - **用户**：宿主机浏览器 `http://127.0.0.1:4520/` 最终体验验收。

---

## 2. 已锁定产品与技术红线（v1）

1. **入口与安全**：`/`、`/index.html`、`/assets/*` 由加固后的 `serveWorkbench` 服务（防穿越、符号链接/inode 校验、严格 CSP）；`/workbench*` 308 重定向到 `/`；`/favicon.ico` 返回 204；`/api/*` 全部保留。
2. **M3 协作流程**：自动审核默认开（新建房间）、小改动自动合入默认关（含 `verify` 门禁与安全一键回退）、运行中实时插话（`broco` 真实 `steer()` 三态回执 + 无 `steer` 通道事件溯源本地排队）。
3. **范围红线**：单写任务串行；个人订阅 Gemini / `agy` 永不进 `broco` 或无人值守循环；`claude-gala` 不进默认模板；所有前端改动严格遵守 [design/DESIGN-WORKBENCH.md](DESIGN-WORKBENCH.md)。

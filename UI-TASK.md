以下决策已确认，不要再追问，直接执行。

实现 IMPLEMENTATION.md 中的前端体验，但你的写入范围严格只有 public/index.html、public/app.js、public/style.css。不写后端、不写其他文件、不运行模型、不委派。主控并行做后端和记录器。无需安装依赖，原生浏览器 JS。完成后用 node --check public/app.js 验证语法，报告摘要。

API 合约（主控负责实现）：

GET /api/conversations 返回 {app:'agent-dialogue',updatedAt:ISO,sources:[{id:'broco'|'claude-gala'|'claude-me',name,status:'ok'|'waiting'|'error'|'not-installed',detail:string}],conversations:[{id,title,project,worker:'codex'|'deepseek'|'claude-gala'|'claude-me'|'claude',workerLabel,caller,status:'running'|'queued'|'returned'|'accepted'|'error'|'stopped'|'unknown',statusLabel,updatedAt,startedAt,rounds:number,messageCount:number,preview:string,searchText:string,origin:'broco'|'wrapper'|'historical',relatedId:null|string}]}

GET /api/conversations/<encodeURIComponent(id)> 返回 { ...列表会话字段,model,sessionId,sourceLabel,warning:string|null,messages:[{id,round:number,kind:'request'|'reply'|'progress'|'pending'|'error',from,to,text,at:ISO|null,timeLabel:string}],relatedId,relatedTitle }。at无精确时间必须显示timeLabel说明，例「轮次开始」。注意单条会话id会含冒号，以encodeURIComponent编码。

界面：四个模型筛选项，公司的claude-gala和broco的claude必须区分（后者另有下拉筛选选项或“全部”里保留独立标签），不要将不确认账号的claude算入公司。任务正文搜索在列表searchText做。自动每2秒加载列表与当前详情，避免重复渲染相同内容导致失去展开/滚动/选择状态；刷新失败显示离线并保留最后数据。真实全空状态。默认最新任务。

整体应像好用的中文聊天阅读器：深蓝侧栏、浅色主阅读区，克制的青绿/橙紫模型颜色。正文16px，左右有层次的交接消息，原文长文本展开/收起以及复制；标题/任务元信息渐进展开。请求回复按轮分组，右侧显示谁交给谁。不要用假数据填充。安全：原文用textContent，不把内容拼到innerHTML。样式适配窄窗口和长代码/长路径。顶部“协作对话”，说明一句“查看模型之间真实的任务交接与回复”。有“关于记录”折叠，解释未知调用方、个人远端不能逐步直播、回复不等于验收。

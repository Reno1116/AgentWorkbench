# 协作对话窗口：第一版实现规格

以下决策已确认，不要再追问，直接执行。用户要看模型之间实际如何交接、追问、回复，不需要控制任务。你是被 Codex 委派的实现者。

## 范围与分工

- 在此独立目录制作本机应用；全中文，名字「协作对话」。Node 24 标准库 + 原生 HTML/CSS/JS，无第三方依赖。只监听 127.0.0.1:4520，禁止对外发布。
- 创建 package.json、server.mjs、lib/*.mjs、public/index.html/app.js/style.css、test/*.test.mjs、README.md、Start.ps1、打开协作对话.cmd、.gitignore。
- 不修改 C 盘、别的项目、broco 数据库和调用脚本，不调用模型，不派其他工人，不提交 Git。
- 主控会并行制作 integrations/ 下的 PowerShell 对话记录器和安装器，不读写 integrations/、data/、evidence/。你只按下列协议读取 data/calls/。不要创建虚构示例来充当真实记录。

## 数据源一：broco

只读打开 C:/Users/WIN10/.broco/registry-v2.sqlite，projects 表字段 id,name,repoPath；各项目数据库在 ~/.broco/projects/{id}/tickets.sqlite。用 node:sqlite DatabaseSync({readOnly:true})，只 SELECT/query_only；确保断开时关闭，不更改 journal/checkpoint/schema。可用 BROCO_HOME 配置路径。

实际表结构：
- conversations(id,name,cwd,model,status,activity,turn,worker_pid,provider,native_id,transport)
- turns(cid,turn,status,started,finished,error)
- messages(id,cid,turn,number,kind,content,error)；kind 常见 prompt/reply/assistant/pending/next/steer；用 ORDER BY id 读完整历史，不限最后10条
- collaboration(cid,parent,parent_turn,worktree,branch,baseline,files)，parent 是关联执行任务；不是足够证明执行模型发起了审查，别伪造调用关系
- tickets(cid,title,stage,flag,created,updated,started)
- tasks(cid,number,title,start_turn,end_turn,model,thinking,outcome,outcome_reason,outcome_at)

仅展示实际交换的 messages 正文。不要展示 reasoning/thinking/system prompt/隐藏推理。prompt 是「调用方 → 模型」，reply/assistant 是「模型 → 调用方」。无证据的调用方显示「调用方未记录」，不能随意把它写为 Codex。provider codex→Codex，custom:deepseek→DeepSeek，claude→Claude（broco）；不能冒充个人/公司账号已确认。显示模型原ID。

读取完整历史；在详情中按轮次分组。reply 是任务回复，不是已经通过验收。stage/status/flag/outcome 准确区分执行中/排队/回复已返回，待验收/已验收/异常/已停止。数据库缺失、锁定、结构不兼容时显示连接错误，不伪装为空/正常。

## 数据源二：直接 Claude 调用记录

AGENT_DIALOGUE_DATA 默认项目根/data。每个 data/calls/<uuid>.json 为记录器原子写入的 UTF-8 文件，结构：
```
{schema:1,id,worker:"claude-gala"|"claude-me",caller:"Codex"|"Claude"|"调用方未记录",callerSessionId:null|string,project:"D:\\...",prompt:string,startedAt:ISO,updatedAt:ISO,finishedAt:null|ISO,status:"running"|"returned"|"error"|"interrupted",pid:number,processStartedAt:ISO,sessionId:null|string,resume:null|string,model:null|string,reply:null|string,error:null|string,exitCode:null|number,origin:"wrapper"}
```

不把未结束的 running 因耗时长判定失败；若记录器进程确实不存在（或PID重用且启动时间不匹配）可显示「记录中断，结果未知」，不冒充成功或已停止远端。不要对进程执行终止。轮询每2秒。续聊依据 worker+project+sessionId/resume 精确合并，同一个 call 仍保留独立轮次；无 sessionId 不能猜合并。同时兼容 JSON BOM 与单条损坏，错误要可见。

## 接入说明

展示数据源状态：「broco 对话」和「Claude 直接调用」。为两个 Claude 名称分别说明等待首条调用/记录可用；主控安装器将写 data/integrations.json，形如 {schema:1,installedAt:ISO,workers:{"claude-gala":true,"claude-me":true}}。有安装标记但无调用时说「已接入，等待下一次调用」；不能说历史数据已接入或实测通过。

## 产品与界面

- 专注对话，左侧任务列表，右侧聊天原文时间线。顶栏4个参与方 Codex / Claude·公司 / Claude·个人 / DeepSeek，显示各自记录数量并可筛选。再有项目筛选、正文搜索、状态筛选。清晰显示数据刷新时间与离线/失败状态。
- 每条消息展示谁→谁、派单/追问/过程回复/最终回复、时间（无精确消息时间则明确「轮次开始/结束」）、轮次编号。展开完整原文、复制、搜索高亮可选；不能截断而无展开入口。任务标题与路径折叠等信息渐进展开。当前等待回复显示占位信息，不补写内容。
- 视觉像成熟的聊天阅读器：深蓝导航/侧栏、浅色主阅读区、模型有克制的标识色。留白充分，正文至少16px，元数据至少13px，中文可读。长代码和长路径不会撑破布局。适配窄窗口。不要堆状态大卡片或营销标语。
- 页面不展示内部协议、数据库表名等实现细节。必要边界在「关于记录」折叠说明中呈现：本机记录；不包含私有思考过程；旧记录未知调用方；远端逐步执行未接入时只显示派单和返回。
- 自动更新不得重置筛选/选中任务/滚动位置/已展开文本；在底部且有新消息才跟随。页面按钮都要可用且有真实空状态；首次应选最新有对话任务。
- 浏览器端不依赖CDN/联网字体；原文使用 textContent 避免HTML执行。API仅提供GET；校验 Host / Origin / Sec-Fetch-Site，拒绝跨站读取（可无Origin本机CLI）；不允许任意文件路径API，不将data目录作为静态资源。仅固定白名单静态路由。
- 敏感值基础遮盖（Bearer令牌、明显api_key/password/token赋值），字段与正文输出前统一处理；不要删除普通任务文本，说明「原文，明显凭据已遮盖」。不要读取或显示其他凭据文件。原始记录不上传。
- API建议 /api/conversations 提供列表与source状态，/api/conversations/:id 提供完整详情。server.mjs 导出可测创建方法，仅作为入口运行时监听。health返回app标识。
- Start.ps1 检查健康标识，不重复启动；用绝对Node路径或Get-Command；后台进程 WindowStyle Hidden，stdout/stderr到data，等待服务就绪后打开本机网页；端口占用其他程序则报错。不需开机自启。

## 验证

使用 node --test；必要真实逻辑用私有fixture验证：完整历史超过10条、真实状态映射、关联任务不伪造调用者、续聊合并及不同项目/账号不混线、坏日志不使整体丢失、隐藏思考不显示、XSS文本显示、敏感值遮盖、跨站/Host/非GET/路径越界拒绝、连接错误不会呈正常、无数据无假内容。不启动真实模型。
完成运行 npm test 与 node --check，回复改动摘要、实际测试输出摘要和待主控浏览器验证项。不要完整复制文件进回复。

// Only public model text and a small allow-list of tool metadata leave the RPC layer.
const names = new Map([
  ['commandExecution', '执行命令'], ['fileChange', '修改文件'], ['webSearch', '搜索网页'],
  ['mcpToolCall', '调用工具'], ['dynamicToolCall', '调用工具'], ['imageView', '查看图片'],
  ['collabAgentToolCall', '协作任务'],
]);

export function codexActivity(emit, { method, params }, thread, turn) {
  if (!params || (params.threadId != null && params.threadId !== thread)
    || (turn && params.turnId != null && params.turnId !== turn)) return false;
  if (!emit) return true;
  if (method === 'item/agentMessage/delta') {
    emit({ kind: 'text', text: params.delta });
  } else if (method === 'item/started' || method === 'item/completed') {
    const item = params.item;
    if (!item?.id) return true;
    const start = method === 'item/started';
    if (item.type === 'agentMessage') emit({ kind: 'break' });
    if (item.type === 'reasoning') emit({ kind: start ? 'thinking' : 'thoughtEnd' });
    const label = names.get(item.type);
    if (label) {
      const files = Array.isArray(item.changes) && item.changes.slice(0, 10).map(change => change?.path).join('\n');
      emit({ kind: start ? 'tool' : 'toolEnd', id: item.id, label,
        detail: item.command || files || item.tool || item.path,
        failed: ['failed', 'declined'].includes(item.status) || Number(item.exitCode) > 0 });
    }
  }
  return true;
}

export function geminiActivity(emit, call, name, status) {
  if (!emit) return;
  const { input, toolCallId: id } = call;
  const done = ['completed', 'failed', 'cancelled'].includes(status);
  const command = input.command ?? input.CommandLine ?? call.command;
  const path = call.locations[0]?.path ?? input.path ?? input.file_path ?? input.AbsolutePath;
  const label = command ? '执行命令' : ({
    read: '读取文件', edit: '修改文件', search: '搜索文件', execute: '执行命令',
    fetch: '获取内容', delete: '删除文件', move: '移动文件',
  })[call.kind] ?? name;
  emit({ kind: done ? 'toolEnd' : 'tool', id, label, detail: command || path || name,
    failed: done && status !== 'completed' });
}

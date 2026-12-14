import { stripCodeAndQuotes } from './relay.mjs';

// Only narrow implicit write eligibility. Explicit requests still pass the room's permission gates.
export function needsWorkspace(text, fallback = false) {
  const prose = stripCodeAndQuotes(text).replace(/@[\w-]+/gu, '').trim();
  if (!prose) return /^(@[\w-]+\s*)+$/u.test(text.trim()); // Legacy mention-only dispatch
  if (/只读|(?:先不|别|不要|禁止|不用|无需|不需要)(?:直接|动手)?(?:改|写|动|落盘|修改|实现|修复)|仅(?:分析|讨论|梳理)|\bread[- ]only\b|\bdo not (?:edit|write|modify)\b/i.test(prose)) return false;
  const clauses = prose.split(/[，。；,;!\n]/u).reverse();
  for (const clause of clauses) {
    if (/怎么|如何|为什么|是否|能否|什么原因|[?？]|[吗呢]\s*$|\b(?:how|why|what)\b/i.test(clause)) return false;
    if (/按(?:照)?[^，。]{0,32}(?:修复|实施|修改|实现|执行|落地)/.test(clause)) return true;
    if (/(?:然后|并且|直接|并|请|帮我|再)(?:修复|修改|实现|写入|落盘|提交|执行)/.test(clause)) return true;
    if (/讨论|梳理|分析|排查|解释|总结|调研|研究|查阅|阅读|查看|看看|看下|读一下|审查|评估|建议|给出方案|修复方案|修改方案|\b(?:review|discuss|explain|investigate|read|summarize)\b/i.test(clause)) return false;
    if (/修复|修改|改成|改为|实现|新增|添加|移除|删除|替换|更新|创建|写入|落盘|重构|优化|生成文件|提交|推送|合并|发起|新建|提PR|发布|拍板|执行|动手|继续做|写代码|\b(?:change|write|edit|fix|implement|update|create|delete|commit|worktree)\b/i.test(clause)) return true;
  }
  return fallback;
}

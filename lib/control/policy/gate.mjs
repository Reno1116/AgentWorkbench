import { createHash } from 'node:crypto';
import path from 'node:path';
import { checkHardBlock, isMutatingTool, isReadOnlyTool } from './hardblock.mjs';
import { inside, pathKey } from './room-path.mjs';
import { providerBaseUrl } from '../security.mjs';
import { credentialContent, reasons } from './redlines.mjs';

export { isReadOnlyTool };

export function effectiveMode(room) {
  if (!room?.allowMemberWrite || room.archived) {
    return { mode: 'read_only', actor: 'policy:switch_off', reason: 'switch_off' };
  }
  return { mode: 'write', actor: null, reason: null };
}

function normalizeParameters(value) {
  if (Array.isArray(value)) return value.map(normalizeParameters);
  if (value instanceof Headers) return [...value.entries()];
  if (value instanceof URL) return value.href;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, normalizeParameters(value[key])]));
  }
  return value;
}

export function commandKey(tool, cwd) {
  const { name, ...parameters } = tool;
  // Keep command whitespace, content and argument order where they can affect execution.
  const directory = path.resolve(cwd);
  const normalizedCwd = process.platform === 'win32' ? directory.toLowerCase() : directory;
  return createHash('sha256').update(JSON.stringify([name, normalizeParameters(parameters), normalizedCwd])).digest('hex');
}

export function createSessionAllowance() {
  const scopes = new Map();
  return {
    commandKey,
    grant(scopeKey, key) {
      if (!scopeKey || !key) throw new TypeError('Missing session scope or command key');
      if (!scopes.has(scopeKey)) scopes.set(scopeKey, new Set());
      scopes.get(scopeKey).add(key);
    },
    has(scopeKey, key) {
      return scopes.get(scopeKey)?.has(key) ?? false;
    },
    clear(scopeKey) {
      scopes.delete(scopeKey);
    },
  };
}

const fileEdit = /^(?:write|edit|write_file|edit_file|multiedit|replace_file_content|multi_replace_file_content)$/i;
const nativePatch = /^(?:filechange|item\/fileChange\/requestApproval|applyPatchApproval)$/i;
const packageScript = /^(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:test|run\s+(?:test|check|build|lint))$/;
const nodeTests = /^node(?:\.exe)?\s+--test(?:\s+(?!-)(?:[\w.-]+[\\/])*[\w.*-]+\.[cm]?js)*$/;

function publicLookup(tool, targets) {
  if (targets.length || tool.body != null || tool.headers != null || tool.command != null || isMutatingTool(tool)) return false;
  if (/^(?:web_?search|google_web_search)$/i.test(tool.name)) {
    return !tool.url && !tool.method && typeof tool.query === 'string' && Boolean(tool.query.trim());
  }
  if (!/^(?:http|web_?fetch|fetch_url|read_url_content)$/i.test(tool.name)
    || !/^(?:GET|HEAD)$/i.test(tool.method ?? 'GET') || typeof tool.url !== 'string') return false;
  try {
    // Only structured requests. Shell network commands may include uploads or arbitrary curl options.
    const url = new URL(tool.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
    if ([...url.searchParams.keys()].some(key => /token|key|sig|auth|password|secret|cookie/i.test(key))) return false;
    return Boolean(providerBaseUrl(url.origin));
  } catch {
    return false;
  }
}

function routineDevelopment(tool, ctx, targets) {
  if (tool.method != null || tool.url != null) return false;
  if (typeof tool.command === 'string') {
    // Exact, standalone scripts only. Never extend auto approval to arbitrary options or pipelines.
    const command = tool.command.trim();
    return !/[\r\n]/.test(command) && (packageScript.test(command)
      || (nodeTests.test(command) && !command.includes('..')));
  }
  if (nativePatch.test(tool.name)) {
    if (!Array.isArray(tool.changes) || !tool.changes.length || !tool.changes.every(change =>
      ['add', 'update'].includes(change?.kind?.type) && !change.kind.move_path && !change.kind.movePath
      && !change.move_path && !change.movePath && targets.includes(change.path))) return false;
  } else if (!fileEdit.test(tool.name)) return false;
  if (!ctx.workspaceRoot || !ctx.worktreePaths?.some(root =>
    pathKey(root) === pathKey(ctx.workspaceRoot))) return false;
  const cwd = ctx.cwd ?? ctx.workspaceRoot;
  if (!inside(ctx.workspaceRoot, cwd)) return false;
  return targets.length > 0 && targets.every(target => {
    if (typeof target !== 'string' || !target.trim()) return false;
    const file = path.resolve(cwd, target);
    return inside(ctx.workspaceRoot, file) && pathKey(file) !== pathKey(ctx.workspaceRoot);
  });
}

export function evaluatePermission({ room, tier, tool, ctx = {}, sessionAllowance, scopeKey }) {
  if (credentialContent.test(String(tool.query ?? '')) || credentialContent.test(String(tool.url ?? ''))) {
    return { decision: 'deny', actor: 'policy:hardblock', rule: 'R2', reason: reasons.R2 };
  }
  const targets = [...(tool.targets ?? []), ...(tool.target === undefined ? [] : [tool.target])];
  let review = false;
  for (const target of targets.length ? targets : [undefined]) {
    const verdict = checkHardBlock({ ...tool, target }, { ...ctx, tier });
    if (verdict.block) return { decision: 'deny', actor: 'policy:hardblock', rule: verdict.rule, reason: verdict.reason };
    review ||= verdict.review;
  }
  if (tier !== 'auto' && tier !== 'full') return { decision: 'deny', actor: 'policy:invalid_tier', reason: 'invalid_tier' };
  const { mode, actor, reason } = effectiveMode(room);
  const read = isReadOnlyTool(tool) || publicLookup(tool, targets);
  if (mode === 'read_only') {
    return read ? { decision: 'allow' } : { decision: 'deny', actor, reason };
  }
  if (review) return { decision: 'prompt', reason: 'Python 脚本动态生成子命令，需确认后执行' };
  if (tier === 'full') return { decision: 'allow' };
  const bypass = tool.BypassSandbox === true;
  if (!bypass && (read || routineDevelopment(tool, ctx, targets))) return { decision: 'allow' };
  const cwd = ctx.cwd ?? ctx.workspaceRoot;
  const key = cwd && commandKey(tool, cwd);
  if (key && sessionAllowance?.has(scopeKey, key)) return { decision: 'allow', actor: 'policy:session_allow' };
  if (bypass) return { decision: 'prompt', reason: 'bypass_sandbox', commandKey: key };
  return { decision: 'prompt', commandKey: key };
}

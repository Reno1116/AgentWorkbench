import { createHash } from 'node:crypto';
import path from 'node:path';
import { checkHardBlock, isMutatingTool, isReadOnlyTool } from './hardblock.mjs';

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

export function evaluatePermission({ room, tier, tool, ctx = {}, sessionAllowance, scopeKey }) {
  const hardBlock = checkHardBlock(tool, { ...ctx, tier });
  if (hardBlock.block) {
    return { decision: 'deny', actor: 'policy:hardblock', rule: hardBlock.rule, reason: hardBlock.reason };
  }
  if (tier !== 'auto' && tier !== 'full') return { decision: 'deny', actor: 'policy:invalid_tier', reason: 'invalid_tier' };
  const { mode, actor, reason } = effectiveMode(room);
  if (mode === 'read_only') {
    return isMutatingTool(tool) ? { decision: 'deny', actor, reason } : { decision: 'allow' };
  }
  if (tier === 'full') return { decision: 'allow' };
  const bypass = tool.BypassSandbox === true;
  if (!bypass && isReadOnlyTool(tool)) return { decision: 'allow' };
  const cwd = ctx.cwd ?? ctx.workspaceRoot;
  const key = cwd && commandKey(tool, cwd);
  if (key && sessionAllowance?.has(scopeKey, key)) return { decision: 'allow', actor: 'policy:session_allow' };
  if (bypass) return { decision: 'prompt', reason: 'bypass_sandbox', commandKey: key };
  return { decision: 'prompt', commandKey: key };
}

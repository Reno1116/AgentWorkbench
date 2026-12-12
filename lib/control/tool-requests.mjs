import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathKey } from './security.mjs';
import { checkHardBlock } from './policy/hardblock.mjs';
import { isReadOnlyTool } from './policy/gate.mjs';

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function permissionTool(request) {
  const call = request?.toolCall ?? request;
  if (!isRecord(call)) return;
  const input = call.input ?? call.args ?? call.rawInput ?? {};
  if (!isRecord(input)) return;
  const rawCommand = input.command ?? input.CommandLine ?? call.command;
  const aliases = {
    Glob: 'list_files', LS: 'list_files', list_dir: 'list_files', find_by_name: 'list_files',
    mcp__winhands__list_dir: 'list_files',
    Grep: 'read', grep_search: 'read', view_file: 'read', view_file_outline: 'read', view_code_item: 'read',
    mcp__winhands__search: 'read', mcp__winhands__read_file: 'read_file',
  };
  const rawName = call.toolName ?? call.name ?? (call.kind === 'search' ? 'read'
    : call.kind === 'execute' ? 'run_command' : call.kind
      ?? (call.method ?? (rawCommand !== undefined ? 'run_command'
        : /^[a-z][a-z0-9_]{0,79}$/i.test(call.title ?? '') ? call.title : undefined)));
  if (typeof rawName !== 'string' || !rawName.trim()) return;
  const name = Object.hasOwn(aliases, rawName) ? aliases[rawName] : rawName;
  const nativeCommand = /^(?:item\/commandExecution\/requestApproval|execCommandApproval)$/i.test(name);
  const nativeFileChange = /^(?:item\/fileChange\/requestApproval|applyPatchApproval)$/i.test(name);
  if (rawCommand !== undefined && typeof rawCommand !== 'string'
    && (!Array.isArray(rawCommand) || rawCommand.some(part => typeof part !== 'string'))) {
    return nativeCommand ? { name, invalidReason: 'invalid_command' } : undefined;
  }
  const command = Array.isArray(rawCommand) ? rawCommand.join(' ') : rawCommand;
  const changeTargets = changes => Array.isArray(changes)
    ? changes.flatMap(entry => [entry?.path, entry?.filePath, entry?.file_path, entry?.move_path, entry?.movePath,
      entry?.kind?.move_path, entry?.kind?.movePath]).filter(path => typeof path === 'string' && path.trim())
    : isRecord(changes) ? Object.keys(changes) : [];
  const targets = [...new Set([
    input.AbsolutePath, input.DirectoryPath, input.SearchPath, input.SearchDirectory, input.TargetFile,
    input.file_path, input.FilePath, input.path, input.Path, input.target, input.targets, call.target, call.targets,
    Array.isArray(call.locations) ? call.locations.filter(loc => typeof loc?.path === 'string' && loc.path.trim())
      .map(loc => loc.path) : undefined,
    ...changeTargets(call.changes), ...changeTargets(input.changes),
  ].filter(value => value !== undefined).flat())];
  if (targets.some(target => typeof target !== 'string' || !target.trim())) {
    return nativeFileChange ? { name, invalidReason: 'invalid_file_targets' } : undefined;
  }
  for (let i = 0; i < targets.length; i++) targets[i] = targets[i].replace(/^\/(?=[a-z]:[\\/])/i, '');
  // Check the actual command or affected files before approving the native action.
  if (/commandexecution|execcommand/i.test(name) && !command?.trim()) {
    return nativeCommand ? { name, invalidReason: 'missing_command' } : undefined;
  }
  if (/filechange|applypatch/i.test(name) && !targets.length) {
    return nativeFileChange ? { name, invalidReason: 'missing_file_targets' } : undefined;
  }
  return {
    ...input, name, targets, target: undefined, command, kind: call.kind ?? input.kind,
    ...(nativeFileChange && call.changes !== undefined ? { changes: call.changes } : {}),
    BypassSandbox: input.BypassSandbox === true || call.BypassSandbox === true ? true : input.BypassSandbox,
    method: input.method ?? (/^(?:GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE)$/i.test(call.method ?? '') ? call.method : undefined),
    content: input.content ?? input.Content ?? input.new_string ?? input.patch ?? call.content,
  };
}

const fingerprintExcluded = new Set(['data', '.agentdialogue', '.git', 'node_modules']);

export function scopedTarget(root, cwd, target) {
  const file = relative(root, resolve(cwd, target));
  if (!file || file === '..' || file.startsWith('..' + sep) || isAbsolute(file)) return null;
  return file.split(sep).join('/');
}

export function approvalFingerprint(root, targets, roomId) {
  if (!targets.length) return null;
  const canonicalRoot = realpathSync(root);
  const files = [];
  for (const target of targets) {
    const normalized = scopedTarget(root, root, target);
    if (!normalized || normalized.split('/').some(part => fingerprintExcluded.has(part.toLowerCase()))) continue;
    if (checkHardBlock({ name: 'Read', target: normalized }, { workspaceRoot: root, roomId }).block) {
      throw new Error('Protected approval target');
    }
    const file = join(canonicalRoot, normalized);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) {
      files.push([normalized, null]);
      continue;
    }
    if (pathKey(realpathSync(file)) !== pathKey(file)) throw new Error('Aliased approval target');
    if (stat.isFile()) {
      if (stat.nlink !== 1) throw new Error('Aliased approval target');
      files.push([normalized, createHash('sha256').update(readFileSync(file)).digest('hex')]);
    }
  }
  if (!files.length) return null;
  if (files.length === 1 && files[0][1] !== null) return files[0][1];
  return createHash('sha256').update(JSON.stringify(files)).digest('hex');
}

export function approvalRisk(tool, r6) {
  if (r6 || /(?:^|[\s;&|])(?:rm|del|erase|rmdir|remove-item|format)(?:\.exe)?\b|\bgit\s+(?:reset|clean)\b/i.test(tool.command ?? '')) return 'high';
  return isReadOnlyTool(tool) ? 'low' : 'medium';
}

export function persistedTargets(targets) {
  if (targets.length === 1 && !targets[0].startsWith('[')) return targets[0];
  return targets.length ? JSON.stringify(targets) : undefined;
}

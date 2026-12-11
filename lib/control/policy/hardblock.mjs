import { lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import {
  reasons, credentialFile, credentialContent, controlFile, destructiveExecutable, destructiveGit, agentCommand,
  curlToShell, literalScriptPipe, dynamicScript, destructiveNpm,
  removeCommand, recursiveOption, rootOperand, privilegeCommand, protectedCommandTarget,
  agentExecutable, gitWorktreeCommand, gitBranchCreation, directOutboundCommand, protectedSystemPath,
} from './redlines.mjs';

const alwaysProtectedComponent = /(?:^|\/)(?:\.git|\.agentdialogue)(?:\/|$)/i;
const writeProtectedComponent = /(?:^|\/)node_modules(?:\/|$)/i;
const driveAbsolute = /^[a-z]:\//i;
const homeProtectedComponent = /^\.(?:claude|agents|codex|aws|gnupg|config)(?:\/|$)/i;
const homePrefix = /^(?:~|%USERPROFILE%|\$env:USERPROFILE|\$HOME|\$\{HOME\})\//i;
const sensitiveDriveDirectory = /^[a-z]:\/(?:program files(?: \(x86\))?|programdata)(?:\/|$)/i;
const userProfileDirectory = /^[a-z]:\/users\/[^/]+/i;

function externalKey(value) {
  return pathKey(value).toLowerCase().split('/').map(part => part.replace(/[. ]+$/, '')).join('/');
}

function insideExternal(root, target) {
  const base = externalKey(root);
  const key = externalKey(target);
  return key === base || key.startsWith(base.endsWith('/') ? base : base + '/');
}

function protectedHomePath(key, homes = []) {
  const prefix = key.match(homePrefix)?.[0];
  if (prefix) return homeProtectedComponent.test(key.slice(prefix.length));
  return homes.some(home => key.startsWith(home + '/') && homeProtectedComponent.test(key.slice(home.length + 1)));
}

function deny(rule) {
  return { block: true, rule, reason: reasons[rule] };
}

function pathKey(value) {
  const key = path.posix.normalize(value.replaceAll('\\', '/'));
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

function inside(root, target) {
  const base = pathKey(root);
  const key = pathKey(target);
  return key === base || key.startsWith(base.endsWith('/') ? base : base + '/');
}

// Walk past missing components while resolving the nearest existing ancestor.
// lstat distinguishes a broken symbolic link from a genuinely missing file.
function resolveExisting(target) {
  try {
    return realpathSync.native(target);
  } catch (error) {
    if (error.code !== 'ENOENT' || lstatSync(target, { throwIfNoEntry: false })) throw error;
    const parent = path.dirname(target);
    if (parent === target) throw error;
    return path.join(resolveExisting(parent), path.basename(target));
  }
}

function ownsWorktree(target, ctx) {
  if (ctx.worktreePaths?.some(root => inside(root, target))) return true;
  const parts = pathKey(target).split('/');
  return parts.some((part, index) => part.toLowerCase() === '.worktrees' && parts[index + 2]
    && ctx.changeIds?.some(id => String(id).toLowerCase() === parts[index + 2].toLowerCase()));
}

function crossesRoom(target, ctx) {
  const parts = pathKey(target).toLowerCase().split('/');
  const room = String(ctx.roomId ?? '').toLowerCase();
  return parts.some((part, index) => {
    const owner = parts[index + 1];
    if (!owner || owner === room) return false;
    if (part === 'rooms' || part === 'approvals') return true;
    if (!['.worktrees', 'worktrees', 'isolation'].includes(part)) return false;
    // The existing caller supplies a workspace root even before it supplies worktree metadata.
    const scope = parts.slice(0, index + (part === '.worktrees' ? 3 : 2)).join('/');
    const inCurrentWorkspace = ctx.workspaceRoot && inside(scope, ctx.workspaceRoot);
    return !inCurrentWorkspace && !ownsWorktree(target, ctx);
  });
}

class TargetError extends Error {
  constructor(rule) {
    super(reasons[rule]);
    this.rule = rule;
  }
}

function checkRoomPath(target, ctx) {
  if (crossesRoom(target, ctx)) throw new TargetError('R7');
}

function hasCredentialPath(target) {
  return pathKey(target).split('/').some(part => credentialFile.test(part.replace(/[. ]+$/, '')));
}

function checkFullPaths(paths, ctx, { mutates, commandTarget, realRoot }) {
  const homes = [process.env.USERPROFILE, homedir()].filter(Boolean).map(externalKey);
  const workspaces = [ctx.workspaceRoot, realRoot, ...(ctx.worktreePaths ?? [])].filter(Boolean);
  const tempRoots = [tmpdir(), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Temp')]
    .filter(Boolean).flatMap(entry => [entry, resolveExisting(entry)]);
  const inWorkspace = target => workspaces.some(ws => insideExternal(ws, target));
  const inTemp = target => tempRoots.some(tmp => insideExternal(tmp, target));
  const envReserved = [
    [process.env.APPDATA, false],
    [process.env.LOCALAPPDATA, true],
  ].filter(([entry]) => Boolean(entry));
  const configReserved = (ctx.protectedPaths ?? []).flatMap(entry => [
    path.resolve(ctx.workspaceRoot, entry), path.resolve(ctx.projectRoot ?? ctx.workspaceRoot, entry),
  ]).filter(Boolean);
  for (const target of paths) {
    const key = externalKey(target);
    const userDirectory = key.match(userProfileDirectory)?.[0];
    if (protectedSystemPath.test(key) || alwaysProtectedComponent.test(key)
      || protectedHomePath(key, homes) || sensitiveDriveDirectory.test(key)
      || /%LOCALAPPDATA%|\$env:LOCALAPPDATA/i.test(key)
      || (userDirectory && !homes.includes(userDirectory))
      || (commandTarget && /^(?:[a-z]:)?\/$/.test(key))
      || (mutates && /^(?:[a-z]:)?\/[^/]*$/.test(key))) throw new TargetError('R1');
  }
  for (const [entry, allowTemp] of envReserved) {
    if ([entry, resolveExisting(entry)].some(root => paths.some(target =>
      (!inWorkspace(target) && !(allowTemp && inTemp(target)) && insideExternal(root, target))
      || (mutates && insideExternal(target, root) && !workspaces.some(ws => insideExternal(root, ws)))))) {
      throw new TargetError('R1');
    }
  }
  for (const entry of configReserved) {
    if ([entry, resolveExisting(entry)].some(root => paths.some(target => insideExternal(root, target)
      || (mutates && insideExternal(target, root))))) throw new TargetError('R1');
  }
  for (const entry of ctx.foreignRoots ?? []) {
    if ([entry, resolveExisting(entry)].some(root => paths.some(target => {
      const granted = [ctx.workspaceRoot, realRoot, ...(ctx.worktreePaths ?? [])].some(workspace =>
        externalKey(root) !== externalKey(workspace) && insideExternal(root, workspace) && insideExternal(workspace, target));
      return (insideExternal(root, target) && !granted) || (mutates && insideExternal(target, root));
    }))) throw new TargetError('R1');
  }
}

function targetPaths(target, ctx, { base, mutates = false, readOnly = false, redirected = false, commandTarget = false, directory = false } = {}) {
  const allowOutside = ctx.tier === 'full';
  const { workspaceRoot, protectedPaths = [] } = ctx;
  if (typeof target === 'string') checkRoomPath(target, ctx);
  if (typeof target !== 'string' || !target || typeof workspaceRoot !== 'string' || !workspaceRoot) {
    throw new TargetError('R1');
  }
  const normalized = target.replaceAll('\\', '/');
  const relativeDrive = /^[a-z]:(?!\/)/i;
  const foreignDrive = process.platform !== 'win32' && /^[a-z]:/i.test(normalized)
    && !(allowOutside && driveAbsolute.test(normalized));
  const ambiguousWindowsPath = process.platform === 'win32'
    && /(?:[.: ](?=\/|$)|:)/.test(normalized.replace(/^[a-z]:/i, '').replace(/(^|\/)\.\.?(?=\/|$)/g, '$1'));
  const ambiguousFullPath = allowOutside && (/:/.test(normalized.replace(/^[a-z]:/i, ''))
    || /~\d+(?=[. /]|$)/i.test(normalized) || (process.platform === 'win32' && /^\/(?!\/)/.test(normalized)));
  if (normalized.startsWith('//') || relativeDrive.test(normalized) || foreignDrive || ambiguousWindowsPath || ambiguousFullPath
    || (allowOutside && (protectedHomePath(externalKey(normalized)) || /%LOCALAPPDATA%|\$env:LOCALAPPDATA/i.test(normalized)))
    || (redirected && /(?:^|\/)nul(?:[.: ][^/]*)?(?:\/|$)/i.test(normalized))
    || protectedSystemPath.test(pathKey(normalized))) {
    throw new TargetError('R1');
  }
  const root = path.resolve(workspaceRoot);
  const virtualDrive = process.platform !== 'win32' && driveAbsolute.test(normalized);
  const lexical = virtualDrive ? path.win32.normalize(normalized).replaceAll('\\', '/') : path.resolve(base ?? root, normalized);
  checkRoomPath(lexical, ctx);
  if (hasCredentialPath(normalized)) throw new TargetError('R2');
  const realRoot = realpathSync.native(root);
  const lexicalRoot = inside(root, lexical) ? root : realRoot;
  const insideLexical = inside(lexicalRoot, lexical);
  const traversesParent = normalized.split('/').includes('..');
  if (allowOutside && traversesParent && !insideLexical) throw new TargetError('R1');
  let real = resolveExisting(virtualDrive ? path.resolve(base ?? root, normalized) : lexical);
  if (traversesParent && !virtualDrive) {
    // Resolve each ancestor before walking up so a link cannot hide an escape.
    const anchor = path.parse(normalized).root;
    real = resolveExisting(path.resolve(base ?? root, anchor));
    for (const component of normalized.slice(anchor.length).split('/')) {
      if (component) real = resolveExisting(path.join(real, component));
    }
  }
  checkRoomPath(real, ctx);
  if (hasCredentialPath(real)) throw new TargetError('R2');
  const insideReal = inside(realRoot, real);
  const owned = ownsWorktree(lexical, ctx) && ownsWorktree(real, ctx);
  const outside = !insideLexical || !insideReal;
  const absolute = driveAbsolute.test(normalized) || path.isAbsolute(normalized);
  const externalBase = base && !inside(root, base) && !inside(realRoot, base);
  if (outside && ((!owned && (!allowOutside || (!absolute && !externalBase)))
    || (allowOutside && (traversesParent || /[*?\[\]]|[. ]$/.test(normalized))))) {
    throw new TargetError('R1');
  }
  if (allowOutside) checkFullPaths([lexical, real], ctx, { mutates, commandTarget, realRoot });

  const reserved = [
    [process.env.APPDATA],
    [process.env.USERPROFILE && path.join(process.env.USERPROFILE, '.claude')],
    [process.env.USERPROFILE && path.join(process.env.USERPROFILE, '.ssh')],
    ['C:/Windows'],
    ...protectedPaths.map(entry => [entry, root, mutates]),
  ];
  for (const [entry, entryBase, protectAncestors] of reserved) {
    if (!entry || (!entryBase && !path.isAbsolute(entry))) continue;
    const absolute = path.resolve(entryBase ?? root, entry);
    const canonical = resolveExisting(absolute);
    if ([absolute, canonical].some(protectedPath => [lexical, real].some(targetPath =>
      inside(protectedPath, targetPath) || (protectAncestors && inside(targetPath, protectedPath))))) {
      throw new TargetError('R1');
    }
  }

  const relative = [path.relative(lexicalRoot, lexical), path.relative(realRoot, real)].map(pathKey);
  const components = [pathKey(normalized), pathKey(lexical), pathKey(real), ...relative];
  const dependencyPath = components.some(value => writeProtectedComponent.test(value));
  if (components.some(value => alwaysProtectedComponent.test(value))
    || (dependencyPath && (!readOnly || mutates || (insideLexical && !insideReal)))) {
    throw new TargetError('R1');
  }
  if (directory && !statSync(real).isDirectory()) throw new TargetError('R1');
  return { components, real };
}

export function resolveOutsideCwd(target, ctx, { mutates = false } = {}) {
  if (ctx.tier !== 'full') throw new TargetError('R1');
  return targetPaths(target, ctx, { directory: true, readOnly: !mutates }).real;
}

export function requireWorkspaceRoot(target) {
  try {
    const paths = [target, realpathSync.native(target)];
    if (paths.some(hasCredentialPath)) throw new TargetError('R2');
    checkFullPaths(paths, {}, { commandTarget: true });
  } catch (error) {
    if (!(error instanceof TargetError)) throw error;
    return false;
  }
  return true;
}

const readonlyFileTools = new Set(['read', 'read_file', 'readfile', 'get_file', 'list_files']);
const unsafeReadOption = /(?:^|[\s"'])(?:--(?:output|ext-diff|textconv|pre|pre-glob|exec|exec-path)(?:[=\s"']|$)|-OutFile\b)/i;
const readonlyCommand = /^(?:ls|dir|get-childitem|gci|cat|get-content|gc|type|head|tail|rg|grep|findstr|tree|resolve-path|get-item|where-object|\?|foreach-object|%|select-object|select|select-string|measure-object|sort-object|sort|convertto-json|compare-object|format-table|ft|format-list|fl|wc|write-output|echo)$/i;
const readonlyExpression = /^\$_?(?:\.\w+)*(?:\s+-(?:notmatch|match|eq|ne|like|notlike|gt|lt|ge|le|in|notin)\s+.+)?$/i;

function isReadOnlyInvocation({ name, args, program }) {
  if (args.some(arg => unsafeReadOption.test(arg))) return false;
  if (readonlyExpression.test([program, ...args].join(' '))) return true;
  if (name === 'node') return args.length === 1 && /^(?:-v|--version)$/.test(args[0]);
  if (name === 'git') {
    if (isGitStashList(args)) return true;
    const [verb, ...options] = args.map(unquote);
    if (verb === 'branch') return options.every(arg => /^(?:--list|-l|-a|-r|-v|-vv|--all|--remotes|--show-current)$/.test(arg));
    return /^(?:status|diff|log|show|rev-parse|ls-files|--version)$/i.test(verb ?? '');
  }
  if (name === 'npm') return /^(?:ls|test)$/.test(args[0]) || (args[0] === 'run' && args[1] === 'test');
  if (name === 'schtasks') return /^\/query$/i.test(unquote(args[0] ?? ''));
  if (name === 'test-path') return testPathOperands(args) !== null;
  return readonlyCommand.test(name);
}

export function isReadOnlyTool(tool) {
  const name = String(tool?.name ?? '').toLowerCase();
  if (!tool || isMutatingTool(tool) || tool.url != null || tool.method != null) return false;
  if (readonlyFileTools.has(name) && tool.command == null) return true;
  if (typeof tool.command !== 'string' || !tool.command.trim()) return false;
  const powerShell = powerShellTool.test(name);
  const command = stripReadOnlyRedirections(tool.command, powerShell);
  if (/\$\(|`|\x00/.test(command)) return false;
  const invocations = shellInvocations(command, powerShell);
  return invocations.length > 0 && invocations.every(isReadOnlyInvocation);
}

const shellToken = /(?<!\S)(?:2>&1|1>&2)(?=[\s;|)}]|$)|[0-9]*>+|<+|(?:[^\s"';&|<>{}()]+|"[^"\r\n]*"|'[^'\r\n]*')+|[;&|{}()\r\n]+|["']/g;
const shellSeparator = /^[;&|{}()\r\n]+$/;
const shellRedirection = /^(?:[0-9]*>+|<+)$/;
const outputRedirection = /^(?:[0-9]*>+)$/;
const discardOperator = /^[0-9]?>>?$/;
const discardTarget = /^(?:\/dev\/null|nul)$/i;
const powerShellTool = /powershell|pwsh/i;
const powerShellLauncher = /^(?:powershell|pwsh)$/i;
const powerShellCommand = /^\s*(?:powershell|pwsh)(?:\.exe)?(?:\s+-(?:noprofile|nologo|noninteractive))*\s+-(?:c|command)\s+([\s\S]+)$/i;
const descriptorCopy = /^(?:2>&1|1>&2)$/;
const shellWrapper = {
  cmd: /^\/[ck]$/i,
  powershell: /^-(?:c|command)$/i,
  pwsh: /^-(?:c|command)$/i,
  bash: /^-[a-z]*c$/i,
  sh: /^-[a-z]*c$/i,
};
const mutatingTool = /^(?:(?:write|delete|remove|move|rename|overwrite|replace|edit|copy|create)(?:_?(?:file|directory|dir|path|files))?|apply_patch|multiedit|notebookedit|(?:multi_)?replace_file_content|filechange)$/i;
const mutatingCommand = /^(?:rm|rmdir|rd|del|erase|mv|move|ren|rename|cp|copy|robocopy|install|truncate|tee|sed|mkdir|touch|new-item|remove-item|move-item|rename-item|copy-item|set-content|add-content|clear-content|out-file|tee-object|set-itemproperty|new-itemproperty|remove-itemproperty|set-item|clear-item|invoke-expression|iex|start-process|icacls|takeown|new-service|set-service|set-acl)$/i;
const fileCommand = /^(?:cat|type|get-content|gc|ls|dir|get-childitem|gci|get-item|resolve-path|more|less|head|tail|touch|mkdir|new-item|test-path)$/i;

function discardsOutput(operator, operand, powerShell) {
  return discardOperator.test(operator)
    && (discardTarget.test(operand ?? '') || (powerShell && /^\$null$/i.test(operand ?? '')));
}

function stripDiscardRedirections(command, powerShell) {
  const tokens = [...command.matchAll(shellToken)];
  let stripped = '';
  let cursor = 0;
  for (let index = 0; index < tokens.length; index++) {
    const { 0: operator, index: start } = tokens[index];
    if (start && !/[ \t]/.test(command[start - 1])) continue;
    const operand = tokens[index + 1];
    const last = descriptorCopy.test(operator) ? tokens[index]
      : operand && discardsOutput(operator, operand[0], powerShell) ? operand : null;
    if (!last) continue;
    const end = last.index + last[0].length;
    if (end < command.length && !/[\s;|)}]/.test(command[end])) continue;
    stripped += command.slice(cursor, start) + ' ';
    cursor = end;
    if (last === operand) index++;
  }
  return stripped + command.slice(cursor);
}

function stripReadOnlyRedirections(command, powerShell) {
  const payload = command.match(powerShellCommand)?.[1].trimEnd();
  if (payload) {
    const quoted = /^(?:"[^"]*"|'[^']*')$/.test(payload);
    if (quoted || (powerShell && !/^['"]/.test(payload))) {
      const inner = quoted ? unquote(payload) : payload;
      const stripped = stripDiscardRedirections(inner, true);
      if (stripped !== stripDiscardRedirections(inner, false)) return stripped;
    }
  }
  return stripDiscardRedirections(command, powerShell);
}

function unquote(token) {
  return token.replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single);
}

function executable(token = '') {
  return path.win32.basename(unquote(token)).replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '').toLowerCase();
}

function testPathOperands(args) {
  const paths = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const option = unquote(arg);
    const pathType = option.match(/^-pathtype(?::(.*))?$/i);
    if (pathType) {
      const value = pathType[1] ?? unquote(args[++index] ?? '');
      if (!/^(?:leaf|container|any)$/i.test(value)) return null;
      continue;
    }
    if (/^-(?:path|literalpath|isvalid)$/i.test(option)) continue;
    const operand = arg.replace(/^-(?:path|literalpath):/i, '');
    for (const part of operand.match(/(?:[^,"']+|"[^"]*"|'[^']*')+/g) ?? []) {
      const target = unquote(part);
      if (!target || /^[~@\u2013\u2014\u2015-]|[:$\x60]/.test(target.replace(/^[a-z]:[\\/]/i, '/'))) return null;
      paths.push(target);
    }
  }
  return paths;
}

// Read only literal words, redirects and common shell launchers. Never evaluate shell expansions.
function shellInvocations(command, powerShell, depth = 0) {
  if (depth > 8) return [];
  const invocations = [];
  let words = [];
  for (const token of [...(command.match(shellToken) ?? []), ';']) {
    if (!shellSeparator.test(token)) {
      words.push(token);
      continue;
    }
    if (!words.length) continue;
    const [program, ...args] = words;
    words = [];
    const name = executable(program);
    const wrapper = Object.hasOwn(shellWrapper, name) && shellWrapper[name];
    const flag = wrapper ? args.findIndex(arg => wrapper.test(unquote(arg))) : -1;
    if (flag !== -1) {
      const [payload, ...rest] = args.slice(flag + 1);
      if (payload) {
        const quoted = /^['"]/.test(payload);
        const payloadPowerShell = powerShellLauncher.test(name) && (quoted || powerShell);
        invocations.push(...shellInvocations(quoted ? unquote(payload) : [payload, ...rest].join(' '), payloadPowerShell, depth + 1));
        // Redirects after a quoted payload belong to the calling shell.
        if (quoted && rest.some(arg => shellRedirection.test(arg))) invocations.push({ name: '', args: rest, powerShell });
      }
      continue;
    }
    if (name === 'start') {
      const executableArgs = args.filter(arg => !/^\/[a-z]+$/i.test(arg));
      if (executableArgs.length > 1 && /^['"]/.test(executableArgs[0])) executableArgs.shift();
      if (executableArgs.length) invocations.push(...shellInvocations(executableArgs.join(' '), false, depth + 1));
      continue;
    }
    invocations.push({ name, args, program, powerShell });
    if (dynamicScript.test(name)) {
      const payload = args.join(' ').replace(/^-(?:c|command)(?:\s+|:)/i, '');
      if (payload) invocations.push(...shellInvocations(unquote(payload), powerShell, depth + 1));
    }
  }
  for (const [, double, single] of command.matchAll(literalScriptPipe)) {
    invocations.push(...shellInvocations(double ?? single, false, depth + 1));
  }
  return invocations;
}

function gitSubcommand(args) {
  for (let index = 0; index < args.length; index++) {
    const arg = unquote(args[index]);
    if (!arg.startsWith('-')) return arg;
    if (/^(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env)$/.test(arg)) index++;
  }
}

function isGitStashList(args) {
  const words = args.map(unquote);
  return gitSubcommand(args) === 'stash' && words[words.indexOf('stash') + 1] === 'list';
}

function npmSubcommand(args) {
  for (let index = 0; index < args.length; index++) {
    const word = unquote(args[index]);
    if (!word.startsWith('-')) return word;
    if (/^--(?:registry|prefix|cache|userconfig|globalconfig|loglevel|workspace)$|^-w$/i.test(word)) index++;
  }
}

function writesCommandOutput(name, args) {
  const words = args.map(unquote);
  if (words.some(arg => /^-outfile(?:[:=]|$)/i.test(arg))) return true;
  if (name === 'curl') return words.some(arg => /^-[oO]|^--(?:output|remote-name)(?:=|$)/.test(arg));
  if (name === 'wget') return words.some(arg => /^-O|^--output-document(?:=|$)/.test(arg));
  if (name !== 'git') return false;
  return words.some(arg => /^--output(?:=|$)/.test(arg))
    || (gitSubcommand(args) === 'archive' && words.slice(words.indexOf('archive') + 1).some(arg => /^-o/.test(arg)));
}

export function isMutatingTool(tool = {}) {
  const name = String(tool.name ?? '').split(/__|[.:/]/).at(-1);
  return tool.content != null || mutatingTool.test(tool.kind ?? '') || mutatingTool.test(name)
    || /^(?:item\/fileChange\/requestApproval|applyPatchApproval)$/i.test(tool.name ?? '')
    || /^(?:post|put|patch|delete)$/i.test(String(tool.method ?? '').trim())
    || (typeof tool.command === 'string' && shellInvocations(tool.command, powerShellTool.test(tool.name ?? '')).some(({ name, args, powerShell }) =>
      mutatingCommand.test(name) || dynamicScript.test(name) || writesCommandOutput(name, args)
      || args.some((arg, i) => outputRedirection.test(arg) && !discardsOutput(arg, args[i + 1], powerShell))
      || (name === 'git' && !isGitStashList(args)
        && (/^(?:add|commit|push|checkout|switch|merge|rebase|reset|clean|stash|remote|tag|fetch|pull|worktree|update-ref|restore|rm|mv|cherry-pick|revert)$/i.test(gitSubcommand(args) ?? '')
          || (gitSubcommand(args) === 'branch' && !isReadOnlyInvocation({ name, args }))))
      || (name === 'npm' && /^(?:install|i|ci|uninstall|publish|login|update|link|unpublish|pack)$/i.test(npmSubcommand(args) ?? ''))));
}

function commandTargets(invocations, full) {
  const targets = [];
  for (const { name, args, powerShell } of invocations) {
    const mutates = mutatingCommand.test(name) || writesCommandOutput(name, args);
    const operands = [];
    let redirect = '';
    for (const arg of args) {
      if (descriptorCopy.test(arg)) continue;
      if (shellRedirection.test(arg)) {
        redirect = arg;
        continue;
      }
      const word = unquote(arg);
      if (redirect) {
        if (!discardsOutput(redirect, arg, powerShell)) {
          targets.push({ target: word, mutates: outputRedirection.test(redirect), redirected: true });
        }
        redirect = '';
        continue;
      }
      if (name === 'test-path') operands.push(arg);
      const target = word.replace(/^(?:--?[\w-]+[=:]|@)(?=.)/, '');
      const pathLike = /^(?:[a-z]:|[.~]?[\\/]|\.{2}[\\/]|%APPDATA%|\$env:APPDATA|%USERPROFILE%[\\/]|\$env:USERPROFILE[\\/])/i.test(target)
        || hasCredentialPath(target) || /(?:^|[\\/])(?:rooms|approvals|\.worktrees|worktrees|isolation)[\\/]/i.test(target)
        || protectedSystemPath.test(pathKey(target)) || alwaysProtectedComponent.test(pathKey(target))
        || (writeProtectedComponent.test(pathKey(target)) && !readonlyExpression.test([name, ...args].join(' ')))
        || (full && (protectedHomePath(externalKey(target)) || /%LOCALAPPDATA%|\$env:LOCALAPPDATA/i.test(target)));
      if (target && ((full && driveAbsolute.test(target)) || !/^[a-z][\w+.-]*:\/\//i.test(target))
        && ((pathLike && !/^\/[a-z][\w-]*(?::[^\\/]*)?$/i.test(target))
          || ((mutates || fileCommand.test(name)) && !/^[-$]/.test(target)))) {
        targets.push({ target, mutates });
      }
    }
    if (name === 'test-path') {
      const paths = testPathOperands(operands);
      for (const target of paths ?? []) targets.push({ target, mutates });
      if (!paths && operands.some(arg => /(?:[~:@]|\.git\b|\.agentdialogue\b|^-credential\b)/i.test(unquote(arg)))) {
        throw new TargetError('R1');
      }
    }
  }
  return targets;
}

function blockedCommand(command, invocations) {
  return curlToShell.test(command) || removesRoot(command) || agentCommand.test(command)
    || invocations.some(({ name, args, program }) => {
      const words = args.map(unquote);
      const verb = name === 'git' && gitSubcommand(args);
      return (Object.hasOwn(destructiveGit, verb) && destructiveGit[verb].test(words.slice(words.indexOf(verb) + 1).join(' ')))
        || agentExecutable.test(name) || removesRoot([name, ...args].join(' '))
        || destructiveExecutable.test(path.win32.basename(unquote(program ?? '')))
        || (name === 'reg' && words[0]?.toLowerCase() === 'delete')
        || (name === 'npm' && destructiveNpm.test(npmSubcommand(args) ?? ''))
        || (name === 'pnpm' && words[0] === 'dlx' && agentExecutable.test(executable(args[1])))
        || (name === 'bunx' && agentExecutable.test(executable(args[0])));
    })
    || (/\b(?:takeown|icacls)(?:\.exe)?\b/i.test(command)
      && /(?:c:[\\/]windows\b|\$env:(?:windir|systemroot)|%(?:windir|systemroot)%)/i.test(command));
}

function blocksOutbound(tool, ctx, command, invocations) {
  if (directOutboundCommand.test(executable(tool.name))
    || invocations.some(({ name }) => directOutboundCommand.test(name))) return true;
  const headers = tool.headers;
  const pairs = Array.isArray(headers) ? headers
    : typeof headers?.entries === 'function' ? Array.from(headers.entries()) : Object.entries(headers ?? {});
  const sensitiveHeader = /^(?:authorization|proxy-authorization|cookie|set-cookie|.*token.*|x-api-key)$/i;
  const networkCommand = /\b(?:curl(?:\.exe)?|invoke-webrequest|invoke-restmethod|iwr|irm)\b/i.test(command);
  if (pairs.some(([name]) => sensitiveHeader.test(String(name).trim()))
    || (networkCommand && /(?:authorization|cookie|[\w-]*token[\w-]*|x-api-key)\s*[:=]/i.test(command))) return true;
  const writes = /^(?:POST|PUT|PATCH|DELETE)$/i.test(String(tool.method ?? '').trim())
    || (networkCommand && /(?:\s(?:-X\s*|--request[=\s]+|-Method\s+)["']?(?:POST|PUT|PATCH|DELETE)\b|\s-[dFT](?=[^\s-]|\s)|\s(?:--data[\w-]*|--form|--upload-file|-Body)(?=[=\s]|$))/i.test(command));
  if (!writes) return false;
  const urls = [...command.matchAll(/https?:\/\/[^\s"'<>|;&]+/gi)].map(match => match[0]);
  if (tool.url != null) urls.push(tool.url);
  try {
    return !urls.length || urls.some(value => {
      const url = new URL(value);
      return !['https:', 'http:'].includes(url.protocol) || Boolean(url.username || url.password)
        || !ctx.allowedOutboundHosts?.some(host => String(host).toLowerCase() === url.hostname);
    });
  } catch {
    return true;
  }
}

function removesRoot(command) {
  return command.split(/[;&|{}()\r\n]+/).some(part => {
    const operands = part.match(removeCommand)?.[1];
    return operands && recursiveOption.test(operands) && rootOperand.test(operands);
  });
}

function gitOutsideWorktree({ name, args }, ctx, cwd) {
  if (name !== 'git' || isGitStashList(args)) return false;
  const verb = gitSubcommand(args);
  const options = args.map(unquote);
  if (!gitWorktreeCommand.test(verb ?? '') && !options.some(arg =>
    Object.hasOwn(gitBranchCreation, verb) && gitBranchCreation[verb].test(arg))) return false;
  const owned = directory => ctx.worktreePaths?.some(root => inside(root, directory)
    && inside(resolveExisting(root), resolveExisting(directory)));
  try {
    if (!ctx.cwd || !cwd || !owned(cwd)) return true;
    for (let index = 0; index < options.indexOf(verb); index++) {
      const arg = options[index];
      if (/^--(?:work-tree|git-dir)(?:=|$)/.test(arg)) return true;
      if (arg === '-c' || /^(?:--namespace|--config-env)$/.test(arg)) {
        index++;
      } else if (arg === '-C') {
        cwd = path.resolve(cwd, (options[++index] ?? '').replaceAll('\\', '/'));
        if (!owned(cwd)) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

export function checkHardBlock(tool = {}, ctx = {}) {
  const command = String(tool.command ?? '');
  const readOnly = isReadOnlyTool(tool);
  const mutates = isMutatingTool(tool);
  const invoked = command || String(tool.name ?? '');
  const invocations = shellInvocations(invoked, powerShellTool.test(tool.name ?? ''));
  const base = ctx.cwd && path.resolve(ctx.workspaceRoot ?? process.cwd(), ctx.cwd.replaceAll('\\', '/'));
  if (ctx.targetRoomId && String(ctx.targetRoomId).toLowerCase() !== String(ctx.roomId ?? '').toLowerCase()) return deny('R7');
  if (credentialContent.test(command) || credentialContent.test(String(tool.content ?? ''))) return deny('R2');
  if (blockedCommand(invoked, invocations) || invocations.some(item => gitOutsideWorktree(item, ctx, base))) return deny('R3');
  if (blocksOutbound(tool, ctx, command, invocations)) return deny('R4');
  if (privilegeCommand.test(invoked) || invocations.some(({ name, args }) => privilegeCommand.test([name, ...args].join(' ')))) return deny('R5');

  const targets = [];
  const records = tool.target === undefined ? [] : [{ target: tool.target, mutates, explicit: true }];
  try {
    records.push(...commandTargets(invocations, ctx.tier === 'full'));
  } catch (error) {
    return deny(error.rule ?? 'R1');
  }
  for (const record of records) {
    try {
      targets.push(...targetPaths(record.target, ctx, {
        base, mutates: record.mutates || (ctx.tier === 'full' && !readOnly), readOnly,
        redirected: record.redirected, commandTarget: !record.explicit,
      }).components);
    } catch (error) {
      if (error.rule || record.explicit || mutates) return deny(error.rule ?? 'R1');
      // Incidental shell arguments can be globs or expressions rather than paths.
    }
  }

  const modifiesControl = !readOnly
    && (targets.some(target => controlFile.test(target)) || protectedCommandTarget.test(command));
  if (modifiesControl && !(ctx.tier === 'full' && ctx.ackR6 === true)) return deny('R6');
  return modifiesControl ? { block: false, rule: 'R6', acknowledged: true } : { block: false };
}

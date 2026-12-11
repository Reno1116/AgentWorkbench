import { spawn } from 'node:child_process';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, normalize, relative, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlError, jsonBody, projectPath, requireControlToken, requireMutation, requireProjectDirectory, safePath } from './security.mjs';

const binaryExtensions = new Set(('.png .jpg .jpeg .gif .webp .ico .bmp .tiff .avif .heic .pdf .zip .7z .rar .gz .tar ' +
  '.exe .dll .bin .msi .jar .mp3 .wav .ogg .flac .mp4 .webm .mov .avi .mkv .woff .woff2 .ttf .docx .xlsx .pptx').split(' '));
const executableExtensions = new Set('.exe .bat .cmd .ps1 .vbs .msi .reg .lnk .jar .url .scr .hta'.split(' '));
const textLimit = 512 * 1024;
const previewLimit = 64 * 1024;
const workspaceNotFound = () => new ControlError(404, 'WORKSPACE_NOT_FOUND', '该会话工作区已失效');
const fileNotFound = () => new ControlError(404, 'FILE_NOT_FOUND', '文件不存在');
const invalidPath = () => new ControlError(400, 'INVALID_PATH', '路径无效或超出登记目录');

async function resolveFile({ rootKind, rootId, path }, workspace) {
  if (typeof path !== 'string' || !path.trim() || /[\x00-\x1f]/.test(path)) throw invalidPath();
  let target = path;
  const fileUrl = /^file:\/\//i.test(path);
  if (fileUrl) {
    try {
      const url = new URL(path);
      if (url.hostname) throw invalidPath();
      target = fileURLToPath(url);
    } catch { throw invalidPath(); }
  }

  let root;
  try {
    if (fileUrl || isAbsolute(target) || win32.isAbsolute(target)) {
      if (!isAbsolute(target) || /^[\\/]{2}/.test(target)) throw invalidPath();
      target = projectPath(normalize(target));
    } else {
      if (!['room', 'global'].includes(rootKind) || !rootId) throw workspaceNotFound();
      try { root = requireProjectDirectory(await workspace(rootKind, rootId)); }
      catch { throw workspaceNotFound(); }

      const parts = target.split(/[\\/]/).filter(part => part && part !== '.');
      if (!parts.length) throw invalidPath();
      target = safePath(root, ...parts);
    }

    if (!(await lstat(target)).isFile()) throw fileNotFound();
    const absPath = await realpath(target);
    const info = await lstat(absPath);
    if (!info.isFile()) throw fileNotFound();
    return { name: basename(absPath), relPath: root ? relative(root, absPath) : absPath, absPath, info };
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw fileNotFound();
    throw error;
  }
}

async function readPreview(file, size) {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return bytes.subarray(0, offset);
}

async function metadata({ name, relPath, absPath, info }) {
  const header = { ok: true, name, relPath, absPath, size: info.size, mtime: info.mtime.toISOString() };
  const binary = { ...header, kind: 'binary', encoding: null, truncated: false };
  const extension = extname(name).toLowerCase();
  if (binaryExtensions.has(extension)) return binary;

  const file = await open(absPath, 'r');
  try {
    if ((await readPreview(file, 8192)).includes(0)) return binary;
    const truncated = info.size > textLimit;
    const bytes = await readPreview(file, Math.min(info.size, truncated ? previewLimit : textLimit));
    let encoding = 'utf-8';
    let content;
    try { content = new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: truncated }); }
    catch {
      encoding = 'gbk';
      content = new TextDecoder(encoding).decode(bytes, { stream: truncated });
    }
    const kind = truncated ? 'too-large' : ['.md', '.markdown'].includes(extension) ? 'markdown' : 'text';
    return { ...header, kind, encoding, content, truncated };
  } finally { await file.close(); }
}

async function launchFile(absPath, mode, platform, spawnImpl) {
  const reveal = mode === 'reveal';
  const [command, args] = platform === 'win32' ? ['explorer.exe', [reveal ? '/select,' + absPath : absPath]]
    : platform === 'darwin' ? ['open', reveal ? ['-R', absPath] : [absPath]]
      : ['xdg-open', [reveal ? dirname(absPath) : absPath]];
  try {
    const child = spawnImpl(command, args, { detached: true, stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
  } catch {
    throw new ControlError(500, 'FILE_OPEN_FAILED', '无法启动系统文件应用');
  }
}

export function createFileRoutes({ token, workspace, spawnImpl = spawn, platform = process.platform }) {
  return async (req, json, pathname) => {
    // File endpoints distinguish a missing credential from an invalid one.
    if (req.headersDistinct['x-control-token'] === undefined) {
      throw new ControlError(401, 'INVALID_CONTROL_TOKEN', '工作台校验已失效，请刷新后重试');
    }
    requireControlToken(req, token);
    if (req.method === 'GET' && pathname === '/api/control/file/meta') {
      const params = new URL(req.url, 'http://localhost').searchParams;
      const file = await resolveFile(Object.fromEntries(params), workspace);
      return json(200, await metadata(file));
    }
    if (req.method === 'POST' && pathname === '/api/control/file/open') {
      requireMutation(req, token);
      const body = await jsonBody(req, ['rootKind', 'rootId', 'path', 'mode']);
      const { mode = 'open' } = body;
      if (mode !== 'open' && mode !== 'reveal') throw new ControlError(400, 'INVALID_INPUT', '文件操作无效');
      const { absPath, name } = await resolveFile(body, workspace);
      if (mode === 'open' && executableExtensions.has(extname(name).toLowerCase())) {
        throw new ControlError(403, 'EXEC_REFUSED', '出于安全限制，不支持直接运行该类型文件');
      }
      await launchFile(absPath, mode, platform, spawnImpl);
      return json(200, { ok: true });
    }
    throw new ControlError(405, 'METHOD_NOT_ALLOWED', '文件接口不支持此请求方法');
  };
}

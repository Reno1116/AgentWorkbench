import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep, win32 } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ControlError, safePath } from './security.mjs';

export const uploadIdPattern = /^up_[0-9a-f-]{36}$/;
const limit = 20 * 1024 * 1024;
const types = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const unsupported = () => new ControlError(415, 'INVALID_IMAGE', '请选择一张 PNG、JPEG、WebP 或 GIF 图片');
const missing = () => new ControlError(404, 'UPLOAD_NOT_FOUND', '图片不存在');

function imageExtension(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpg';
  if (/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'gif';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  throw unsupported();
}

function decodeFilename(value) {
  try { return decodeURIComponent(value ?? ''); }
  catch { return ''; }
}

// Retain only enough bytes to recognize a boundary split across chunks.
async function* multipart(chunks, boundary, metadata) {
  const opening = Buffer.from('--' + boundary + '\r\n');
  const delimiter = Buffer.from('\r\n--' + boundary);
  let buffer = Buffer.alloc(0);
  let headersRead = false;
  let ended = false;
  for await (const chunk of chunks) {
    buffer = Buffer.concat([buffer, chunk]);
    if (!headersRead) {
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1 && buffer.length <= 8192) continue;
      if (end < opening.length || end > 8192 || !buffer.subarray(0, opening.length).equals(opening)) throw unsupported();
      const headers = buffer.toString('utf8', opening.length, end).split('\r\n');
      const disposition = headers.filter(line => /^content-disposition:/i.test(line));
      const filename = /^content-disposition:\s*form-data\s*;\s*name="[^"]+"\s*;\s*filename="([^"]*)"\s*$/i.exec(disposition[0] ?? '');
      if (disposition.length !== 1 || !filename || headers.some(line => /^content-type:\s*multipart\//i.test(line))) throw unsupported();
      metadata.filename = filename[1];
      buffer = buffer.subarray(end + 4);
      headersRead = true;
    }
    while (!ended) {
      const at = buffer.indexOf(delimiter);
      if (at >= 0 && buffer.length >= at + delimiter.length + 2) {
        const suffix = buffer.toString('latin1', at + delimiter.length, at + delimiter.length + 2);
        if (suffix === '\r\n') throw unsupported();
        if (suffix === '--') {
          yield buffer.subarray(0, at);
          buffer = buffer.subarray(at + delimiter.length + 2);
          ended = true;
          break;
        }
        yield buffer.subarray(0, at + 1);
        buffer = buffer.subarray(at + 1);
        continue;
      }
      const keep = delimiter.length + 1;
      if (buffer.length > keep) {
        yield buffer.subarray(0, buffer.length - keep);
        buffer = buffer.subarray(buffer.length - keep);
      }
      break;
    }
    if (ended && (buffer.length > 2 || !'\r\n'.startsWith(buffer.toString('latin1')))) throw unsupported();
  }
  if (!ended || buffer.length === 1) throw unsupported();
}

export function removeRoomUploads(dataRoot, id) {
  rmSync(safePath(dataRoot, 'uploads', id), { recursive: true, force: true, maxRetries: 2 });
}

export function uploadSummary({ id, filename, mime, bytes }) {
  return { id, filename, mime, bytes, url: '/api/control/uploads/' + id };
}

function within(root, file) {
  const rel = relative(root, file);
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export function createUploads(dataRoot, store) {
  dataRoot = resolve(dataRoot);
  const root = safePath(dataRoot, 'uploads');
  const temp = resolve(root, '.tmp');
  if (lstatSync(temp, { throwIfNoEntry: false })) {
    if (lstatSync(temp).isSymbolicLink() || relative(temp, realpathSync.native(temp))) throw new Error('Invalid upload temporary directory');
    for (const entry of readdirSync(temp)) {
      if (entry.endsWith('.part')) rmSync(resolve(temp, entry), { force: true });
    }
  }

  function locate(row) {
    try {
      const file = resolve(root, row.rel_path);
      if (!within(root, file) || !Object.values(types).includes(row.mime)) throw missing();
      const actual = realpathSync.native(file);
      const info = lstatSync(file);
      if (!within(root, actual) || relative(file, actual) || !info.isFile() || info.nlink !== 1 || info.size !== row.bytes) throw missing();
      return { file, info };
    } catch { throw missing(); }
  }

  async function create(req, roomId) {
    store.room(roomId);
    const type = req.headers['content-type'] ?? '';
    const isMultipart = /^multipart\/form-data(?:;|$)/i.test(type);
    const boundary = /^multipart\/form-data\s*;\s*boundary=(?:"([\w'()+,./:=? -]{1,70})"|([\w'()+,./:=?-]{1,70}))\s*$/i.exec(type);
    if (isMultipart ? !boundary : !Object.values(types).includes(type.toLowerCase())) throw unsupported();
    safePath(dataRoot, 'uploads');
    mkdirSync(temp, { recursive: true });
    if (relative(temp, realpathSync.native(temp))) throw new Error('Invalid upload temporary directory');
    const uuid = randomUUID();
    const id = 'up_' + uuid;
    const part = resolve(temp, uuid + '.part');
    const metadata = { filename: decodeFilename(req.headers['x-filename']) };
    const handle = await open(part, 'wx', 0o600);
    let bytes = 0;
    let prefix = Buffer.alloc(0);
    try {
      try {
        const chunks = req.iterator({ destroyOnReturn: false });
        for await (const chunk of boundary ? multipart(chunks, boundary[1] ?? boundary[2], metadata) : chunks) {
          bytes += chunk.length;
          if (bytes > limit) throw new ControlError(413, 'UPLOAD_TOO_LARGE', '单张图片最多 20 MB');
          if (prefix.length < 12) prefix = Buffer.concat([prefix, chunk.subarray(0, 12 - prefix.length)]);
          await handle.writeFile(chunk);
        }
      } finally { await handle.close(); }
      const ext = imageExtension(prefix);
      const filename = Array.from(win32.basename(metadata.filename).replace(/\p{Cc}/gu, '')).slice(0, 120).join('')
        || 'image.' + ext;
      const diskName = id + '.' + ext;
      const file = safePath(dataRoot, 'uploads', roomId, diskName);
      // Keep the room check, rename and row insert together with respect to room deletion.
      store.room(roomId);
      mkdirSync(resolve(root, roomId), { recursive: true });
      renameSync(part, file);
      const row = { id, room_id: roomId, filename, mime: types[ext], bytes, rel_path: roomId + '/' + diskName, created_at: store.at() };
      try { store.saveUpload(row); }
      catch (error) { rmSync(file, { force: true }); throw error; }
      return { ...uploadSummary(row), roomId };
    } finally { await rm(part, { force: true }); }
  }

  async function read(res, id) {
    const row = uploadIdPattern.test(id) && store.upload(id);
    if (!row) throw missing();
    const { file, info } = locate(row);
    const handle = await open(file, 'r').catch(() => { throw missing(); });
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== row.bytes) throw missing();
      res.writeHead(200, {
        'Content-Type': row.mime, 'Content-Length': row.bytes,
        'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=31536000, immutable',
      });
      await pipeline(handle.createReadStream({ autoClose: false }), res);
    } finally { await handle.close(); }
  }

  function attachments(roomId, ids) {
    if (ids === undefined) return [];
    if (!Array.isArray(ids) || ids.length > 4 || ids.some(id => typeof id !== 'string' || !uploadIdPattern.test(id))) {
      throw new ControlError(400, 'INVALID_ATTACHMENTS', '每条消息最多可添加四张图片');
    }
    return [...new Set(ids)].map(id => {
      const row = store.upload(id);
      if (row?.room_id !== roomId) throw new ControlError(400, 'ATTACHMENT_NOT_IN_ROOM', '图片不在当前房间');
      return uploadSummary(row);
    });
  }

  function forDispatch(roomId, summaries = []) {
    return summaries.map(summary => {
      const row = store.upload(summary.id);
      if (row?.room_id !== roomId) throw missing();
      return { ...summary, absPath: locate(row).file };
    });
  }

  return { create, read, attachments, forDispatch };
}

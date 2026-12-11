import { timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns';
import { lstatSync, realpathSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export class ControlError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const memberIdPattern = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const roomIdPattern = /^r_[a-f0-9]{32}$/;
export const messageIdPattern = /^m_[1-9]\d*$/;
export const modelPattern = /^[A-Za-z0-9._:/-]{1,64}$/;
const windows = process.platform === 'win32';
const reserved = /^(?:con|prn|aux|nul|(?:com|lpt)[0-9])(?:\.|$)/i;

function header(req, name) {
  const values = req.headersDistinct[name];
  if (values === undefined) return undefined;
  if (values.length !== 1) throw new ControlError(403, 'FORBIDDEN_HEADERS', '请求头必须唯一');
  return values[0];
}

export function requireLocalOrigin(req, port, { requireOrigin = false } = {}) {
  const host = header(req, 'host');
  if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host)
    || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
    throw new ControlError(403, 'FORBIDDEN_HOST', '控制面仅允许本机访问');
  }
  const origin = header(req, 'origin');
  const site = header(req, 'sec-fetch-site');
  if (((requireOrigin || origin !== undefined) && origin !== `http://${host}`) || (site !== undefined && site !== 'same-origin')) {
    throw new ControlError(403, 'FORBIDDEN_ORIGIN', '控制面仅接受同源请求');
  }
}

export function requireControlToken(req, token) {
  const sent = header(req, 'x-control-token');
  if (typeof sent !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(sent)
    || !timingSafeEqual(Buffer.from(sent, 'ascii'), Buffer.from(token, 'ascii'))) {
    throw new ControlError(403, 'INVALID_CONTROL_TOKEN', '工作台校验已失效，请刷新后重试');
  }
}

export function requireMutation(req, token) {
  requireControlToken(req, token);
  const type = header(req, 'content-type');
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type ?? '')) {
    throw new ControlError(403, 'INVALID_CONTENT_TYPE', '需要 application/json 请求体');
  }
}

export async function jsonBody(req, fields, limit = 4096) {
  const tooLarge = () => new ControlError(413, 'BODY_TOO_LARGE', '请求体超过大小限制');
  if (Number(req.headers['content-length']) > limit) throw tooLarge();
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ControlError(400, 'INVALID_JSON', '请求体必须是有效 JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) {
    throw new ControlError(400, 'INVALID_INPUT', '请求体字段无效');
  }
  return body;
}

const invalidPath = () => new ControlError(400, 'INVALID_PATH', '路径无效或超出登记目录');

export function pathKey(value) {
  const absolute = resolve(value);
  return windows ? absolute.toLowerCase() : absolute;
}

// Check the nearest existing ancestor too, so a new file cannot be created through a link.
function rejectAliases(path) {
  let candidate = path;
  for (;;) {
    try {
      if (lstatSync(candidate).isSymbolicLink() || pathKey(realpathSync.native(candidate)) !== pathKey(candidate)) {
        throw invalidPath();
      }
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw invalidPath();
      candidate = parent;
    }
  }
}

export function projectPath(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || /[\x00-\x1f]/.test(value)) throw invalidPath();
  const relative = windows ? value.slice(3) : value.slice(1);
  if ((windows && !/^[a-z]:[\\/]/i.test(value)) || relative.split(/[\\/]/).some(part => (
    part === '.' || part === '..' || (windows && (/[<>:"|?*]/.test(part) || /[. ]$/.test(part) || reserved.test(part)))
  ))) throw invalidPath();
  return resolve(value);
}

export function requireProjectDirectory(value) {
  const path = projectPath(value);
  rejectAliases(path);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw invalidPath();
  return path;
}

export function safePath(root, ...parts) {
  if (parts.some(part => !/^[a-z0-9_-][a-z0-9_.-]*$/i.test(part) || part.endsWith('.') || reserved.test(part))) {
    throw invalidPath();
  }
  const file = join(root, ...parts);
  rejectAliases(file);
  return file;
}

const nonPublicV4 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) nonPublicV4.addSubnet(address, prefix, 'ipv4');

const mappedV4 = new BlockList();
mappedV4.addSubnet('::ffff:0:0', 96, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const nonPublicV6 = new BlockList();
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  nonPublicV6.addSubnet(address, prefix, 'ipv6');
}

function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !nonPublicV4.check(address, 'ipv4');
  if (family !== 6) return false;
  if (mappedV4.check(address, 'ipv6')) return !nonPublicV4.check(address, 'ipv6');
  return globalV6.check(address, 'ipv6') && !nonPublicV6.check(address, 'ipv6');
}

const privateV4 = new BlockList();
privateV4.addSubnet('10.0.0.0', 8, 'ipv4');
privateV4.addSubnet('172.16.0.0', 12, 'ipv4');
privateV4.addSubnet('192.168.0.0', 16, 'ipv4');

function isPrivateV4(address) {
  return isIP(address) === 4 && privateV4.check(address, 'ipv4');
}

export const GATEWAY_ORIGIN = 'http://litellm.wckj.com:4000';

export function providerBaseUrl(input, kind = 'public') {
  if (kind === 'company') {
    const invalid = () => new ControlError(400, 'INVALID_INPUT', '公司网关地址固定');
    if (typeof input !== 'string' || /[\p{Cc}\\?#]/u.test(input)) throw invalid();
    const value = input.trim();
    const authority = /^http:\/\/([^/]+)/i.exec(value)?.[1];
    if (!authority || authority.includes('@')) throw invalid();
    let url;
    try { url = new URL(value); }
    catch { throw invalid(); }
    if (url.origin !== GATEWAY_ORIGIN || !['', '/'].includes(url.pathname)
      || url.search || url.hash || url.username || url.password) throw invalid();
    return GATEWAY_ORIGIN;
  }
  const invalid = () => new ControlError(400, 'INVALID_INPUT', '接口地址须为公网 HTTPS 或本机 HTTP 地址');
  if (typeof input !== 'string' || /[\p{Cc}\\?#]/u.test(input)) throw invalid();
  const value = input.trim();
  const authority = /^https?:\/\/([^/]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) throw invalid();
  let url;
  try { url = new URL(value); }
  catch { throw invalid(); }
  if (url.port === '0') throw invalid();
  if (url.protocol === 'http:') {
    if (!/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(authority)) throw invalid();
  } else {
    const hostname = url.hostname.replace(/\.$/, '');
    const address = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
    if (isIP(address)) {
      if (!isPublicAddress(address)) throw invalid();
    } else {
      const labels = hostname.split('.');
      if (labels.length < 2 || hostname.length > 253 || /(?:\.(?:local|internal|localhost)|\.home\.arpa)$/.test(hostname)
        || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw invalid();
      url.hostname = hostname;
    }
  }
  return url.href.replace(/\/+$/, '');
}

export function providerLookup(mode, resolveHost = lookup) {
  const allowed = mode === true || mode === 'local' ? address => address === '127.0.0.1' || address === '::1'
    : mode === 'company' ? address => isPublicAddress(address) || isPrivateV4(address)
      : isPublicAddress;
  // Validate the addresses used by this connection, including DNS answers that change between requests.
  return (hostname, options, callback) => resolveHost(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some(({ address }) => !allowed(address))) {
      return callback(new Error('Disallowed provider address'));
    }
    if (options.all) return callback(null, addresses);
    const [{ address, family }] = addresses;
    return callback(null, address, family);
  });
}

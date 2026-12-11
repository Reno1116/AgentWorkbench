import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { hostname } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlError } from './security.mjs';

const defaultDataRoot = fileURLToPath(new URL('../../data/', import.meta.url));
const digest = value => createHash('sha256').update(value).digest('hex');
const locked = () => new ControlError(409, 'PROJECT_LOCKED', '该工作区当前已有进行中的写入操作');

function readLock(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    try { return { raw, meta: JSON.parse(raw) }; }
    catch { return { raw }; }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function dead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

export function createProjectLocks({
  dataRoot = process.env.AGENT_DIALOGUE_DATA || defaultDataRoot,
  lockDir = join(dataRoot, 'locks'),
  heartbeatMs = 20_000,
  staleMs = 90_000,
  remoteStaleMs = 600_000,
  incompleteStaleMs = 5_000,
  claimStaleMs = 30_000,
} = {}) {
  lockDir = resolve(lockDir);
  const holders = new Map();
  const localHost = hostname();
  const lockPath = key => join(lockDir, digest(key).slice(0, 16) + '.lock');

  function olderThan(file, ms) {
    return Date.now() - fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs > ms;
  }

  function expired(file, { meta }) {
    if (!meta?.hostname || !Number.isSafeInteger(meta.pid) || meta.pid <= 0) return olderThan(file, incompleteStaleMs);
    const local = meta.hostname === localHost;
    if (local && dead(meta.pid)) return true;
    const stamp = Date.parse(meta.heartbeatAt ?? meta.acquiredAt);
    return Number.isFinite(stamp) ? Date.now() - stamp > (local ? staleMs : remoteStaleMs)
      : olderThan(file, incompleteStaleMs);
  }

  function expiredClaim(file, { meta }) {
    return (meta?.hostname === localHost && dead(meta.pid)) || olderThan(file, claimStaleMs);
  }

  const generation = record => typeof record.meta?.lockId === 'string' ? record.meta.lockId : record.raw;

  function unlink(file) {
    try { fs.unlinkSync(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  function writeNew(file, fd, content) {
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } catch (error) {
      fs.closeSync(fd);
      unlink(file);
      throw error;
    }
  }

  // A reclaim uses the same generation check when the removal claim itself was abandoned.
  function remove(file, expected, shouldRemove) {
    const id = generation(expected);
    const claim = file.endsWith('.lock') ? file + '.' + digest(id).slice(0, 24) + '.reap'
      : join(lockDir, digest(basename(file) + ':' + id).slice(0, 40) + '.reap');
    const owner = { lockId: randomUUID(), pid: process.pid, hostname: localHost, acquiredAt: new Date().toISOString() };
    for (let attempt = 0; attempt < 2; attempt++) {
      let fd;
      try { fd = fs.openSync(claim, 'wx'); }
      catch (error) {
        if (error.code === 'ENOENT') return true;
        if (error.code !== 'EEXIST') throw error;
        if (attempt === 0) {
          const previous = readLock(claim);
          if (previous && expiredClaim(claim, previous)) remove(claim, previous, expiredClaim);
        }
        continue;
      }
      writeNew(claim, fd, JSON.stringify(owner));
      fs.closeSync(fd);
      try {
        const current = readLock(file);
        if (!current || generation(current) !== id) return true;
        if (!shouldRemove(file, current) || readLock(claim)?.meta?.lockId !== owner.lockId) return false;
        unlink(file);
        return true;
      } finally {
        if (readLock(claim)?.meta?.lockId === owner.lockId) unlink(claim);
      }
    }
    const current = readLock(file);
    return !current || generation(current) !== id;
  }

  function holder(key) {
    const record = readLock(lockPath(key))?.meta;
    if (!record) return undefined;
    const local = holders.get(key);
    return local && local.lockId === record.lockId ? local.meta : record;
  }

  return {
    acquire(key, meta) {
      const file = lockPath(key);
      fs.mkdirSync(lockDir, { recursive: true });
      const at = new Date().toISOString();
      const lockId = randomUUID();
      const record = {
        pid: process.pid, hostname: localHost, roomId: meta?.roomId ?? null,
        runId: meta?.runId ?? null, projectRoot: meta?.projectRoot ?? key,
        lockId, acquiredAt: at, heartbeatAt: at,
      };
      const prefix = JSON.stringify(record);
      let fd;
      try { fd = fs.openSync(file, 'wx'); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const previous = readLock(file);
        if (previous && (!expired(file, previous) || !remove(file, previous, expired))) throw locked();
        try { fd = fs.openSync(file, 'wx'); }
        catch (retry) {
          if (retry.code === 'EEXIST') throw locked();
          throw retry;
        }
      }

      writeNew(file, fd, prefix);
      const offset = Buffer.byteLength(prefix) - at.length - 2;
      holders.set(key, { lockId, meta });
      // The descriptor always points to this generation, even after its path is reclaimed.
      const timer = setInterval(() => {
        try {
          fs.writeSync(fd, new Date().toISOString(), offset, 'ascii');
          fs.fsyncSync(fd);
        }
        catch { /* The last successful heartbeat determines expiry. */ }
      }, heartbeatMs).unref();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        clearInterval(timer);
        fs.closeSync(fd);
        if (holders.get(key)?.lockId === lockId) holders.delete(key);
        remove(file, { meta: record }, () => true);
      };
    },
    holder,
    current: holder,
  };
}

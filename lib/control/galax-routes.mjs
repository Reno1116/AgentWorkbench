import { spawn } from 'node:child_process';
import { lstat, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { artifactKind, artifactMime, fetchGalaxQuota, parseVideoRange, redactGalax, resolveArtifact, resolveGalaxJob } from './galax-core.mjs';
import { ControlError, jsonBody } from './security.mjs';

const badPath = () => new ControlError(400, 'INVALID_PATH', '控制面路径无效');

export function createGalaxRoutes({ dataRoot, galaxCapabilities, nativeOptions, now }) {
  return async function handleGalaxRoute(req, res, json, path) {
    const method = req.method;
    const galaxPath = path.startsWith('/api/control/galax/') ? path.replace('/api/control/', '/api/') : path;
    if (method === 'GET' && galaxPath === '/api/galax/quota') {
      const refresh = new URLSearchParams(req.url.split('?')[1]).get('refresh') === '1';
      json(200, await fetchGalaxQuota({ refresh, spawnImpl: nativeOptions?.galax?.spawnImpl, now }));
      return true;
    }
    if (method === 'GET' && galaxPath === '/api/galax/capabilities') {
      const refresh = new URLSearchParams(req.url.split('?')[1]).get('refresh') === '1';
      json(200, await galaxCapabilities(refresh));
      return true;
    }
    const artifact = /^\/api\/galax\/artifacts\/([^/]+)\/([^/]+)$/.exec(galaxPath);
    if (artifact && method === 'GET') {
      const [, jobId, filename] = artifact;
      if (redactGalax(filename) !== filename) throw badPath();
      const target = await resolveArtifact(dataRoot, jobId, filename);
      const entry = await lstat(target);
      if (!entry.isFile() || entry.nlink !== 1) throw badPath();
      const handle = await open(target, 'r');
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1 || info.ino !== entry.ino || info.dev !== entry.dev) throw badPath();
        const download = new URLSearchParams(req.url.split('?')[1]).get('download') === '1';
        const mime = artifactMime(filename);
        const kind = artifactKind(filename);
        const seekable = kind === 'video' || kind === 'audio';
        const disposition = !download && (seekable || kind === 'image') ? 'inline' : 'attachment';
        const range = seekable ? parseVideoRange(req.headers.range, info.size) : null;
        if (range === false) {
          res.writeHead(416, { 'Accept-Ranges': 'bytes', 'Content-Range': 'bytes */' + info.size, 'Content-Length': 0 });
          res.end();
          return true;
        }
        res.writeHead(range ? 206 : 200, {
          'Content-Type': mime || 'application/octet-stream',
          'Content-Length': range ? range.end - range.start + 1 : info.size,
          ...(seekable && { 'Accept-Ranges': 'bytes' }),
          ...(range && { 'Content-Range': `bytes ${range.start}-${range.end}/${info.size}` }),
          'Content-Disposition': disposition + '; filename="' + filename + '"',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        await pipeline(handle.createReadStream({ ...range, autoClose: false }), res);
        return true;
      } finally { await handle.close(); }
    }
    if (artifact && method === 'POST' && artifact[2] === 'reveal') {
      const { filename } = await jsonBody(req, ['filename']);
      const target = filename === undefined ? await resolveGalaxJob(dataRoot, artifact[1])
        : await resolveArtifact(dataRoot, artifact[1], filename);
      const [command, args] = process.platform === 'win32'
        ? ['explorer.exe', [filename === undefined ? target : '/select,' + target]]
        : process.platform === 'darwin' ? ['open', filename === undefined ? [target] : ['-R', target]]
          : ['xdg-open', [filename === undefined ? target : dirname(target)]];
      await new Promise((resolve, reject) => {
        const child = (nativeOptions?.galax?.revealSpawnImpl ?? spawn)(command, args, {
          shell: false, windowsHide: true, detached: true, stdio: 'ignore',
        });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
      });
      json(200, { ok: true });
      return true;
    }
    return false;
  };
}

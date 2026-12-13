import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const source = dirname(dirname(fileURLToPath(import.meta.url)));
const target = resolve(process.argv[2]);
const id = process.argv[3];
if (!/^[a-f0-9]{32}$/.test(id) || target !== join(dirname(target), id) || existsSync(target)) {
  throw Error('需要全新的构建目录');
}
const inputs = [
  'server.mjs', 'package.json', 'lib', 'tools/check-arch.mjs', 'tools/check-ui.mjs',
  'tools/arch-baseline.json', 'tools/ui-baseline.json', 'web/package.json', 'web/package-lock.json',
  'web/tsconfig.json', 'web/index.html', 'web/vite.config.ts', 'web/src', 'web/public',
];
function snapshot(copy) {
  const hash = createHash('sha256');
  function visit(path) {
    const file = join(source, path);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) throw Error('源码目录含链接，请先核对');
    if (stat.isDirectory()) {
      for (const name of readdirSync(file).sort()) {
        if (!name.startsWith('.') && name !== 'node_modules') visit(join(path, name));
      }
      return;
    }
    if (!stat.isFile() || !/\.(mjs|js|tsx?|css|html|json|svg|ico|png|webp|jpg|woff2?)$/i.test(file)) return;
    if (/^(?:secret|credentials?|token|auth|config)\.json$/i.test(path.split(/[\\/]/).at(-1))) return;
    const bytes = readFileSync(file);
    hash.update(JSON.stringify([path, bytes.length])).update(bytes);
    if (copy) {
      mkdirSync(dirname(join(target, path)), { recursive: true });
      writeFileSync(join(target, path), bytes);
    }
  }
  for (const input of inputs) visit(input);
  return hash.digest('hex');
}
function run(command, args) {
  const result = spawnSync(command, args, { cwd: target, windowsHide: true, stdio: 'inherit' });
  if (result.status !== 0) throw Error('构建步骤失败');
}
mkdirSync(target);
let complete = false;
try {
  console.log('正在隔离复制并核对源码');
  const digest = snapshot(true);
  if (digest !== snapshot(false)) throw Error('复制期间源码改变，请重新构建');
  console.log('正在检查模块与界面规范');
  run(process.execPath, ['tools/check-arch.mjs']);
  run(process.execPath, ['tools/check-ui.mjs']);
  console.log('正在安装锁定依赖并构建页面');
  run('cmd.exe', ['/d', '/c', 'npm --prefix web ci --prefer-offline --no-audit --no-fund --ignore-scripts && npm --prefix web run build']);
  const page = join(target, 'public/workbench/index.html');
  const html = readFileSync(page, 'utf8');
  const assets = [...html.matchAll(/(?:href|src)="\/(assets\/[^"]+)"/g)];
  if (!assets.length || assets.some(([, name]) => !existsSync(join(dirname(page), name)))) throw Error('页面资源不完整');
  if (digest !== snapshot(false)) throw Error('构建期间源码改变，请重新构建');
  writeFileSync(page, html.replace('<head>', '<head><meta name="workbench-build" content="' + id + '">'));
  writeFileSync(join(target, 'manifest.json'), JSON.stringify({ id, digest }));
  complete = true;
} finally {
  // Only our new, exclusively created staging directory is eligible for cleanup.
  for (const name of complete ? ['web', 'tools'] : ['']) {
    rmSync(join(target, name), { recursive: true, force: true, maxRetries: 3 });
  }
}

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const targetArg = args.find(arg => !arg.startsWith('--'));

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

function usage() {
  console.error('用法: npm run bump -- <patch|minor|major|X.Y.Z> [--dry-run]');
  process.exit(1);
}

if (!targetArg) usage();

const rootPkgPath = join(root, 'package.json');
const rootPkgRaw = readFileSync(rootPkgPath, 'utf8');
const rootPkg = JSON.parse(rootPkgRaw);
const currentMatch = SEMVER_RE.exec(String(rootPkg.version ?? ''));
if (!currentMatch) {
  console.error(`无法解析当前 package.json 版本号: ${rootPkg.version}`);
  process.exit(1);
}

let [major, minor, patch] = currentMatch.slice(1).map(Number);
let nextVersion;
if (targetArg === 'patch') {
  nextVersion = `${major}.${minor}.${patch + 1}`;
} else if (targetArg === 'minor') {
  nextVersion = `${major}.${minor + 1}.0`;
} else if (targetArg === 'major') {
  nextVersion = `${major + 1}.0.0`;
} else if (SEMVER_RE.test(targetArg)) {
  nextVersion = targetArg;
} else {
  usage();
}

const currentVersion = rootPkg.version;
if (nextVersion === currentVersion) {
  console.log(`版本号已是 ${currentVersion}，无需变更。`);
  process.exit(0);
}

const updatedFiles = [];

function writeIfChanged(relPath, transform) {
  const absPath = join(root, relPath);
  if (!existsSync(absPath)) return;
  const before = readFileSync(absPath, 'utf8');
  const after = transform(before);
  if (after !== before) {
    if (!dryRun) writeFileSync(absPath, after, 'utf8');
    updatedFiles.push(relPath);
  }
}

function replaceFirstVersionField(raw, next) {
  return raw.replace(/("version"\s*:\s*)"[^"]+"/, `$1"${next}"`);
}

function replaceLockfileVersion(raw, next) {
  let count = 0;
  return raw.replace(/("version"\s*:\s*)"[^"]+"/g, (match, prefix) => {
    count += 1;
    return count <= 2 ? `${prefix}"${next}"` : match;
  });
}

function replaceAssetQueryVersion(raw, next) {
  return raw.replace(/(\/(?:favicon\.ico|icon-192\.png|icon-512\.png|manifest\.json)\?v=)[^"'\s)]+/g, `$1${next}`);
}

writeIfChanged('package.json', raw => replaceFirstVersionField(raw, nextVersion));
writeIfChanged('web/package.json', raw => replaceFirstVersionField(raw, nextVersion));
writeIfChanged('web/package-lock.json', raw => replaceLockfileVersion(raw, nextVersion));
writeIfChanged('web/index.html', raw => replaceAssetQueryVersion(raw, nextVersion));
writeIfChanged('web/public/manifest.json', raw => replaceAssetQueryVersion(raw, nextVersion));
writeIfChanged('public/workbench/index.html', raw => replaceAssetQueryVersion(raw, nextVersion));
writeIfChanged('public/workbench/manifest.json', raw => replaceAssetQueryVersion(raw, nextVersion));

console.log(`${dryRun ? '[dry-run] ' : ''}版本变更: ${currentVersion} -> ${nextVersion}`);
for (const file of updatedFiles) {
  console.log(`  - ${file}`);
}
if (!dryRun) {
  console.log('');
  console.log('建议后续提交与打标签命令:');
  console.log(`  git commit -m "chore(release): bump version to v${nextVersion}"`);
  console.log(`  git tag v${nextVersion} && git push origin main --tags`);
}

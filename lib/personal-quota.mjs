import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

// The project cannot supply a command, key, path or host over HTTP.
const probe = '/opt/safe-code/desktop-api/claude_usage.py';
const defaultSsh = process.platform === 'win32'
  ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
  : '/usr/bin/ssh';

function execute(file, args) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, {
      timeout: 24000, maxBuffer: 16384, windowsHide: true, shell: false,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.end();
  });
}

function asSnapshot(sample) {
  if (sample?.state !== 'available') throw new Error('unavailable');
  if (!Number.isSafeInteger(sample.sampled_at) || sample.sampled_at <= 0) return null;
  const windows = [];
  for (const [key, minutes] of [['five_hour', 300], ['seven_day', 10080]]) {
    const row = sample.windows?.[key];
    if (row === undefined) continue;
    if (!Number.isFinite(row?.used) || row.used < 0 || row.used > 100) return null;
    windows.push({ minutes, usedPercent: row.used, resetsAt: row.resets_at });
  }
  return { schema: 'agent-dialogue.personal-quota.v1', windows,
    updatedAt: new Date(sample.sampled_at * 1000).toISOString() };
}

export function createPersonalAdapter({ dataRoot, home, read, normalizePersonal, QuotaError, run = execute }) {
  const configPath = join(dataRoot || 'data', 'claude-quota.json');
  async function load(path) {
    const text = await read(path, 'utf8');
    if (text.length > 262144) throw new SyntaxError();
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  }
  async function settings() {
    let config;
    try { config = await load(configPath); }
    catch (error) {
      if (error.code === 'ENOENT') return { mode: 'snapshot' };
      throw new QuotaError('format', 'invalid-config');
    }
    if (config?.mode === 'remote' && typeof config.host === 'string' &&
        /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(config.host)) {
      return { mode: 'remote', host: config.host };
    }
    if (config?.mode === 'local' && !config.host &&
        [undefined, 'statusLine', 'safe-code'].includes(config.provider)) {
      return { mode: 'local', provider: config.provider || 'statusLine' };
    }
    throw new QuotaError('format', 'invalid-config');
  }
  return async ({ passive = false } = {}) => {
    const config = await settings();
    const { mode, host, provider } = config;
    const active = mode === 'remote' || provider === 'safe-code';
    if (active && passive) return null;
    const identity = JSON.stringify(config);
    const accountKey = createHash('sha256').update(identity).digest('hex');
    try {
      let snapshot;
      if (active) {
        const output = mode === 'remote'
          ? await run(defaultSsh, ['-T', '-n', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
            '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ConnectTimeout=8',
            host, 'python3 -I ' + probe])
          : await run('/usr/bin/python3', ['-I', probe]);
        snapshot = asSnapshot(JSON.parse(output));
      } else {
        snapshot = await load(mode === 'local'
          ? join(home, '.cache', 'agent-dialogue', 'personal-quota.json')
          : join(dataRoot, 'personal-quota.json'));
      }
      const result = normalizePersonal(snapshot);
      if (!result.updatedAt || result.windows.some(w =>
        ![300, 10080].includes(w.minutes) || w.remainingPercent === null)) throw new SyntaxError();
      if (JSON.stringify(await settings()) !== identity) throw new QuotaError('missing');
      return { ...result, mode, source: active ? 'Claude Code /usage' :
        mode === 'local' ? '本机 Claude 状态栏' : '个人 Claude 订阅导出',
        ...(passive ? {} : { accountKey }) };
    } catch (error) {
      if (error instanceof QuotaError) throw new QuotaError(error.code, accountKey);
      const code = error.killed ? 'timeout' : error.code === 'ENOENT' ? 'missing'
        : error instanceof SyntaxError || error instanceof RangeError ? 'format' : 'network';
      throw new QuotaError(code, accountKey);
    }
  };
}

import { contextualPrompt } from '../relay.mjs';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const OUTPUT_LIMIT = 512 * 1024;
const STDERR_LIMIT = 16 * 1024;
const windows = process.platform === 'win32';
const system = (...segments) => join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...segments);
export const inWorker = () => process.env.BROCO_IN_WORKER === '1' || process.env.AGENT_CROSS_CALL !== undefined;
export const readOnlyBoundary = '只做项目内的只读分析和回答。不要修改项目、访问凭据，也不要通过终端命令调用其他模型或启动后台任务。';

export function wrapperPath(id, ext = 'ps1') {
  return join(homedir(), '.local', 'bin', `${id}.${ext}`);
}

export function parseWrapperOutput(id, stdout) {
  const text = stdout.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n').trimEnd();
  const lines = text.split('\n');
  const prefix = `[${id} 会话 ID:`;
  const footer = lines.at(-1)?.trim() ?? '';
  if (!footer.startsWith(prefix) || !footer.endsWith(']')) return { text: text.trim() };
  const candidate = footer.slice(prefix.length, -1).trim().split(/[\s｜|]/u)[0];
  return { text: lines.slice(0, -1).join('\n').trim(), nativeSessionId: SESSION_ID.test(candidate) ? candidate : undefined };
}

function killTree(child) {
  if (!child.pid) return;
  if (!windows) {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch { child.kill('SIGKILL'); }
    return;
  }
  // On Windows PowerShell may have started descendants that still hold the output pipe.
  try {
    const killer = spawn(system('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
      shell: false, windowsHide: true, stdio: 'ignore',
    });
    killer.once('error', () => { try { child.kill(); } catch {} });
    killer.once('close', code => { if (code) { try { child.kill(); } catch {} } });
  } catch {
    try { child.kill(); } catch {}
  }
}

export function runLocalProcess({ command, args }, { project, signal, timeoutMs, input, offlineExitCode, captureStderr = false }) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve({ stdout: '', stderr: '', stderrTruncated: false, failure: 'CANCELLED' });
    let child;
    try {
      child = spawn(command, args, {
        cwd: project, shell: false, windowsHide: true, detached: !windows,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', captureStderr ? 'pipe' : 'ignore'],
      });
    } catch (error) {
      return resolve({ stdout: '', stderr: '', stderrTruncated: false, failure: error?.code === 'ENOENT' ? 'ADAPTER_OFFLINE' : 'ADAPTER_ERROR' });
    }
    const chunks = [];
    let bytes = 0;
    const errors = [];
    let errorBytes = 0;
    let stderrTruncated = false;
    let failure, fallback;
    const finish = code => {
      clearTimeout(timer);
      clearTimeout(fallback);
      signal?.removeEventListener('abort', cancel);
      const exitFailure = code === 0 ? undefined : code === offlineExitCode ? 'ADAPTER_OFFLINE' : 'ADAPTER_ERROR';
      const stderr = captureStderr ? Buffer.concat(errors, errorBytes).toString('utf8') : '';
      resolve({ stdout: Buffer.concat(chunks, bytes).toString('utf8'), stderr, stderrTruncated, failure: failure ?? exitFailure });
    };
    const stop = reason => {
      if (failure) return;
      failure = reason;
      killTree(child);
      fallback = setTimeout(() => {
        child.kill();
        child.stdout.destroy();
        child.stderr?.destroy();
      }, 3000);
      fallback.unref();
    };
    const cancel = () => stop('CANCELLED');
    const timer = setTimeout(() => stop('TIMEOUT'), timeoutMs);
    timer.unref();
    child.stdout.on('data', chunk => {
      const remaining = OUTPUT_LIMIT - bytes;
      if (remaining > 0) {
        const retained = chunk.subarray(0, remaining);
        chunks.push(retained);
        bytes += retained.length;
      }
      if (chunk.length > remaining) stop('OUTPUT_LIMIT');
    });
    if (captureStderr) child.stderr.on('data', chunk => {
      const remaining = STDERR_LIMIT - errorBytes;
      if (remaining > 0) {
        const retained = chunk.subarray(0, remaining);
        errors.push(retained);
        errorBytes += retained.length;
      }
      // stderr 超过 STDERR_LIMIT 被截断：最后一行可能是残片，解析端不得把 EOF 当作行尾。
      if (chunk.length > remaining) stderrTruncated = true;
    });
    child.once('error', error => { failure ??= error.code === 'ENOENT' ? 'ADAPTER_OFFLINE' : 'ADAPTER_ERROR'; });
    child.once('close', finish);
    signal?.addEventListener('abort', cancel, { once: true });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

export const adapterErrors = {
  CANCELLED: '已取消回合',
  TIMEOUT: '回合超时，已保留收到的文字',
  OUTPUT_LIMIT: '回复超过输出上限，已保留部分文字',
  ADAPTER_OFFLINE: '调用入口不可用',
  ADAPTER_ERROR: '适配器运行失败',
};

export function localReadOnly(id, {
  fixedArgs = [], args = [], timeoutMs = 20 * 60 * 1000, fixture, blockedReason,
  boundary = () => readOnlyBoundary, writeBoundary, supportsEffort = false, offlineExitCode, parseStderrError,
} = {}) {
  const script = wrapperPath(id);
  const executable = system('WindowsPowerShell', 'v1.0', 'powershell.exe');
  async function probe() {
    if (fixture) return { status: 'ready' };
    if (blockedReason) return { status: 'offline', detail: blockedReason };
    if (inWorker()) {
      return { status: 'offline', detail: '当前由工人进程托管，模型入口停用' };
    }
    return windows && existsSync(script) && existsSync(executable)
      ? { status: 'ready' }
      : { status: 'missing', detail: '未找到本机 PowerShell 包装器' };
  }

  async function* dispatch({ project, worktreePath, prompt, signal, session, mode, model, effort, history, guest, allowSilence, instruction }) {
    const writing = mode === 'write' && writeBoundary && worktreePath;
    if (writing) project = worktreePath;
    if ((!writing && mode !== 'chat') || (await probe()).status !== 'ready' || (windows && /[%!&^]/.test(project))) {
      yield { type: 'error', code: 'ADAPTER_OFFLINE', message: adapterErrors.ADAPTER_OFFLINE };
      return;
    }
    const folder = await mkdtemp(join(tmpdir(), 'agent-dialogue-prompt-'));
    try {
      const promptFile = join(folder, 'prompt.txt');
      await writeFile(promptFile, `${(writing ? writeBoundary : boundary)(project)}\n\n${contextualPrompt({ prompt, history, guest, allowSilence, instruction })}`, { mode: 0o600 });
      const wrapperArgs = ['-Dir', project, '-f', promptFile, ...fixedArgs];
      if (model) wrapperArgs.push('-Model', model);
      if (supportsEffort && effort) wrapperArgs.push('-Effort', effort);
      else wrapperArgs.push(...args);
      if (!writing && !guest && SESSION_ID.test(session?.nativeSessionId ?? '')) wrapperArgs.push('-Resume', session.nativeSessionId);
      const invocation = fixture ? fixture(wrapperArgs) : {
        command: executable,
        args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...wrapperArgs],
      };
      const result = await runLocalProcess(invocation, {
        project, signal, timeoutMs, offlineExitCode, captureStderr: Boolean(parseStderrError),
      });
      const { text, nativeSessionId } = parseWrapperOutput(id, result.stdout);
      if (text) yield { type: 'message', text, format: 'markdown', partial: Boolean(result.failure) };
      if (result.failure) {
        // 仅在白名单解析器命中固定错误码时给出具体中文原因；未命中的原始 stderr 一律不透传给前端。
        const mappable = !['CANCELLED', 'TIMEOUT', 'OUTPUT_LIMIT'].includes(result.failure);
        const mapped = mappable && result.stderr && parseStderrError
          ? parseStderrError(result.stderr, { truncated: result.stderrTruncated ?? false })
          : undefined;
        yield { type: 'error', code: result.failure, message: mapped ?? adapterErrors[result.failure] };
      } else if (nativeSessionId && !guest && !writing) yield { type: 'session', nativeSessionId };
    } finally {
      await rm(join(folder, 'prompt.txt'), { force: true });
      await rmdir(folder);
    }
  }

  return { probe, dispatch, auditArgs: [id, '-Dir', '<project>', '-f', '<promptFile>', ...fixedArgs, ...args] };
}

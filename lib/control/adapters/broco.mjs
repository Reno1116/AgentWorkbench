import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { contextualPrompt } from '../relay.mjs';
import { ControlError } from '../security.mjs';

const runFile = promisify(execFile);
const executable = process.platform === 'win32' ? 'broco.cmd' : 'broco';
const commandTimeout = 15_000;

async function execBroco(file, args, options) {
  if (process.platform !== 'win32') return runFile(file, args, options);
  // Windows cannot execFile a .cmd directly. Resolve the npm shim's Node entry without a shell.
  for (const entry of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const directory = entry.replace(/^"|"$/g, '');
    const native = join(directory, 'broco.exe');
    if (existsSync(native)) return runFile(native, args, options);
    const script = join(directory, 'node_modules', '@yanauto', 'broco', 'bin', 'broco');
    if (existsSync(join(directory, file)) && existsSync(script)) {
      return runFile(process.execPath, [script, ...args], options);
    }
  }
  throw Object.assign(new Error('未找到 broco 入口'), { code: 'ENOENT' });
}

function reply(stdout) {
  const output = stdout.trim();
  if (!output) return '';
  let result;
  try { result = JSON.parse(output); }
  catch (error) { if (error instanceof SyntaxError) return output; throw error; }
  if (typeof result === 'string') return result.trim();
  return typeof result?.reply === 'string' ? result.reply.trim() : '';
}

function receipt(stdout) {
  try { return JSON.parse(stdout); }
  catch { return undefined; }
}

export async function probeBroco({ execImpl = execBroco } = {}) {
  try {
    const { stdout } = await execImpl(executable, ['status', '--json'], {
      windowsHide: true, shell: false, timeout: 3000, maxBuffer: 4 * 1024 * 1024, signal: AbortSignal.timeout(3000),
    });
    if (JSON.parse(stdout)?.runner?.online === true) return 'online';
  } catch (error) {
    if (error?.code === 'ENOENT') return 'missing';
  }
  return 'offline';
}

export function createBrocoAdapter({ worker, defaultModel, defaultEffort, execImpl = execBroco, timeoutMs = 15 * 60 * 1000 }) {
  const run = (args, timeout, signal) => execImpl(executable, args, {
    windowsHide: true, shell: false, timeout, maxBuffer: 4 * 1024 * 1024, signal,
  });
  return {
    auditArgs: ['broco', 'say', '--worker', worker],
    async probe() {
      const status = await probeBroco({ execImpl });
      if (status === 'online') return { status: 'ready', detail: `broco 就绪（${worker}）` };
      if (status === 'missing') return { status: 'missing', detail: '未找到 broco 入口' };
      return { status: 'offline', detail: 'broco runner 未启动' };
    },
    async *dispatch({ prompt, history, project, worktreePath, mode, model, effort, allowSilence, guest, instruction, signal, onHandle }) {
      signal?.throwIfAborted();
      const writing = mode === 'write';
      const targetDir = writing && worktreePath ? worktreePath : project;
      const name = `wb-${worker.toLowerCase().replace(/[^a-z0-9]/g, '-')}-${randomUUID().slice(0, 12)}`;
      const directory = await mkdtemp(join(tmpdir(), 'wb-broco-'));
      const promptFile = join(directory, 'prompt.txt');
      const boundary = writing
        ? '当前为写入回合。仅修改当前目录内文件，禁止 git commit/push，禁止访问目录外。禁止读取凭据、转派其他模型或启动后台任务。'
        : '当前为只读回合。仅分析当前项目，禁止修改文件、读取凭据、转派其他模型或启动后台任务。';
      const args = ['say', name, '--project', targetDir, '--file', promptFile, '--worker', worker];
      // Registered projects can resolve --project to the main checkout in broco.
      if (writing) args.push('--cwd', targetDir);
      const selectedModel = model || defaultModel;
      const selectedEffort = effort || defaultEffort;
      if (selectedModel) args.push('--model', selectedModel);
      if (selectedEffort) args.push('--effort', selectedEffort);
      args.push('--bg', '--json');

      const task = (command, extra = [], timeout = commandTimeout, abortSignal) =>
        run([command, name, '--project', targetDir, ...extra], timeout, abortSignal);
      let submitted = false;
      let succeeded = false;
      const replies = [];
      let accepting = false;
      let queued = false;
      let queuedTurn;
      let steering;
      let stopping;
      const stop = () => {
        accepting = false;
        stopping ??= Promise.resolve(steering).then(() => task('stop')).catch(() => {});
      };
      const steer = (text, abortSignal) => {
        if (!accepting || signal?.aborted) return { outcome: 'rejected', reason: '当前回合正在结束' };
        if (queued || steering) return { outcome: 'rejected', reason: '已有插话在投递或排队中' };
        steering = (async () => {
          const file = join(directory, `steer-${randomUUID()}.txt`);
          try {
            await writeFile(file, text, { encoding: 'utf8', mode: 0o600 });
            signal?.throwIfAborted();
            let response;
            try {
              response = receipt((await task('say', ['--worker', worker, '--file', file, '--bg', '--json'], commandTimeout, abortSignal)).stdout);
            } catch (error) {
              // broco prints a valid rejection receipt and exits with status 1.
              const rejected = receipt(error.stdout);
              if (error.code !== 1 || rejected?.outcome !== 'rejected') throw error;
              response = rejected;
            }
            const { outcome, turn, reason } = response ?? {};
            if (outcome === 'queued') {
              queued = true;
              queuedTurn = turn;
            }
            if (outcome === 'injected' || outcome === 'queued') return { outcome };
            if (outcome === 'rejected') return { outcome, reason: typeof reason === 'string' && reason.trim()
              ? reason.trim().slice(0, 240) : 'broco 拒绝了本次插话' };
            return { outcome: 'uncertain', reason: 'broco 返回了无法识别的回执' };
          } catch {
            return { outcome: 'uncertain', reason: '未能确认 broco 是否收到插话' };
          } finally {
            await rm(file, { force: true }).catch(() => {});
          }
        })().finally(() => { steering = undefined; });
        return steering;
      };
      async function waitForReply(turn, afterWait) {
        const pinned = Number.isSafeInteger(turn) && turn > 0;
        const { stdout } = await task('wait', pinned ? [String(turn), '--json'] : ['--json'], timeoutMs, signal);
        afterWait?.();
        signal?.throwIfAborted();
        const showArgs = ['--json', '--compact'];
        if (pinned) showArgs.push('--turn', String(turn));
        return reply(stdout) || reply((await task('show', showArgs, commandTimeout, signal)).stdout);
      }
      try {
        await writeFile(promptFile, contextualPrompt({
          prompt, history: guest ? [] : history, guest, allowSilence,
          instruction: [instruction, boundary].filter(Boolean).join('\n\n'),
        }), { encoding: 'utf8', mode: 0o600 });
        signal?.throwIfAborted();
        submitted = true;
        // Let say settle before stopping, so a late receipt cannot create a ticket after stop.
        const initial = receipt((await run(args, commandTimeout)).stdout);
        if (initial?.outcome === 'rejected' || initial?.error) {
          throw new ControlError(502, 'BROCO_REJECTED', 'broco 未接受本次派单');
        }
        signal?.addEventListener('abort', stop, { once: true });
        signal?.throwIfAborted();
        accepting = true;
        onHandle?.({ steer });
        replies.push(await waitForReply(initial?.turn, () => { accepting = false; }));
        await steering;
        signal?.throwIfAborted();
        if (queued) replies.push(await waitForReply(queuedTurn));
        signal?.throwIfAborted();
        if (!replies.some(Boolean) && !allowSilence && !writing) {
          throw new ControlError(502, 'EMPTY_REPLY', 'broco 未返回回复文本');
        }
        succeeded = true;
      } catch (error) {
        if (submitted) stop();
        signal?.throwIfAborted();
        throw error;
      } finally {
        accepting = false;
        onHandle?.(undefined);
        signal?.removeEventListener('abort', stop);
        try {
          await stopping;
          if (submitted) {
            await task('done', ['--result', succeeded ? 'pass' : 'fail', '--why', 'workbench turn']).catch(() => {});
          }
        } finally {
          await rm(directory, { recursive: true, force: true }).catch(() => {});
        }
      }
      signal?.throwIfAborted();
      for (const text of replies.length > 1 ? replies.filter(Boolean) : replies) yield { type: 'message', text };
    },
  };
}

export const broco = createBrocoAdapter({ worker: 'codex', defaultModel: 'gpt-6.2-sol', defaultEffort: 'medium' });

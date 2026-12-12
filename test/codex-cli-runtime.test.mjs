import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryData } from '../tools/control-smoke.mjs';
import { codexMe } from '../lib/control/adapters/codex-me.mjs';

test('Windows npm Codex runs as standalone CLI without changing the parent or approval policy',
  { skip: process.platform !== 'win32' }, async t => {
    const tmp = await temporaryData();
    const bin = join(tmp.directory, 'node_modules', '@openai', 'codex', 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'codex.js'), '');
    const key = 'CODEX_WINDOWS_REGISTERED_CORE';
    const old = process.env[key], path = process.env.PATH;
    t.after(async () => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
      process.env.PATH = path;
      await tmp.remove();
    });
    process.env.PATH = tmp.directory;
    process.env[key] = '1';
    for (const mode of ['chat', 'write']) {
      let launch;
      const adapter = codexMe({ spawnImpl(command, args, options) {
        launch = { command, args, env: options.env };
        throw new Error('fixture stops before starting any model');
      } });
      const req = { mode, project: tmp.directory, prompt: 'fixture' };
      for await (const event of adapter.dispatch(req)) assert.equal(event.type, 'degraded');
      assert.equal(launch.command, process.execPath);
      assert.equal(launch.args[0], join(bin, 'codex.js'));
      assert.ok(launch.args.includes('approval_policy="on-request"'));
      assert.ok(launch.args.includes(mode === 'chat' ? 'sandbox_mode="read-only"' : 'sandbox_mode="workspace-write"'));
      assert.equal(launch.env[key], undefined);
      assert.equal(process.env[key], '1');
    }
  });

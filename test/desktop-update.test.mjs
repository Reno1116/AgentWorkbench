import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('桌面更新只快进已检查的当前上游，保留本地改动并拒绝过期目标', {
  skip: process.platform !== 'win32',
}, t => {
  const base = mkdtempSync(join(tmpdir(), 'aw updates '));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const remote = join(base, 'remote'), local = join(base, 'local');
  const run = (cwd, exe, ...args) => execFileSync(exe, args, {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 60000,
  }).trim();
  const git = (cwd, ...args) => run(cwd, 'git', '-c', 'user.name=Fixture',
    '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args);
  function commit(dir, content) {
    writeFileSync(join(dir, 'file'), content);
    git(dir, 'add', 'file');
    git(dir, 'commit', '-qm', content);
  }
  copyFileSync('desktop/BranchUpdates.cs', join(base, 'BranchUpdates.cs'));
  writeFileSync(join(base, 'Probe.csproj'), `<Project Sdk="Microsoft.NET.Sdk">
    <PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType>
    <ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable></PropertyGroup>
  </Project>`);
  writeFileSync(join(base, 'Program.cs'), `
    using System.Text.Json;
    var git = new BranchUpdates(args[0]);
    var state = await git.Check();
    if (args[1] == "apply") await git.Advance(state);
    if (args[1] == "stale") {
        try { await git.Advance(state with { Target = state.Head }); throw new Exception("accepted stale"); }
        catch (IOException) { }
    }
    Console.WriteLine(JsonSerializer.Serialize(state));
  `);
  run(base, 'dotnet', 'build', '-p:NuGetAudit=false', '-v:q');
  const check = (action = 'check') => JSON.parse(run(base, 'dotnet',
    join(base, 'bin/Debug/net10.0/Probe.dll'), local, action));
  git(base, 'init', '-q', '-b', 'feature', remote);
  commit(remote, 'initial');
  git(base, 'clone', '-q', '-o', 'backup', remote, local);
  git(local, 'branch', '-m', 'work');
  assert.equal(check().State, 'current');
  commit(remote, 'one');
  commit(remote, 'two');
  const update = check('stale');
  assert.deepEqual([update.Branch, update.Upstream, update.Behind, update.CanApply],
    ['work', 'backup/feature', 2, true]);
  assert.equal(readFileSync(join(local, 'file'), 'utf8'), 'initial');
  const extra = join(local, 'untracked');
  writeFileSync(extra, 'mine');
  assert.equal(check().State, 'dirty');
  assert.equal(readFileSync(extra, 'utf8'), 'mine');
  rmSync(extra);
  check('apply');
  assert.equal(check().State, 'current');
  assert.equal(readFileSync(join(local, 'file'), 'utf8'), 'two');
  writeFileSync(join(local, 'file'), 'draft');
  assert.equal(check().State, 'dirty');
  git(local, 'add', 'file');
  assert.equal(check().CanApply, false);
  commit(local, 'mine');
  assert.equal(check().State, 'ahead');
  commit(remote, 'other');
  assert.equal(check().State, 'diverged');
  assert.equal(readFileSync(join(local, 'file'), 'utf8'), 'mine');
  git(local, 'remote', 'set-url', 'backup', join(base, 'missing'));
  assert.equal(check().State, 'offline');
  git(local, 'branch', '--unset-upstream');
  assert.equal(check().State, 'noUpstream');
  git(local, 'switch', '-q', '--detach');
  assert.equal(check().State, 'noUpstream');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePermission } from '../lib/control/policy/gate.mjs';

const wrap = script => String.raw`"C:\\Program Files\\Runtime\\pwsh.exe" -Command "` + script + '"';
const pipe = source => wrap("Set-Location 工作台;@'\n" + source + "\n'@ | python -B -X utf8 -");
const inline = source => wrap('Set-Location 工作台;python -B -X utf8 -c \\"' + source + '\\"');
const decide = (command, tier = 'full', write = true) => evaluatePermission({
  room: { allowMemberWrite: write }, tier,
  ctx: { workspaceRoot: process.cwd(), projectRoot: process.cwd(), cwd: process.cwd() },
  tool: { name: 'item/commandExecution/requestApproval', command },
});

const examples = [
  pipe(`import json, tempfile, sys
sys.path.insert(0,'qa')
from verify import server,opener
with tempfile.TemporaryDirectory() as data, server(data) as base:
    with opener.open(base+'/api/models?refresh=1',timeout=25) as r:
        print(r.status)
        for k,v in json.load(r).items():
            groups=v['groups']
            print(k,v['status'], 'unconfigured' if v.get('reason','').startswith('未配置') else '',sum(bool(g) for g in groups.values()) if v['status']=='available' else 0,all(not any(x in m.lower() for x in ('gemini','agy','embedding')) for g in groups.values() for m in g))`),
  inline("import build_desktop as b,tempfile;app=b.QCoreApplication([]);tmp=tempfile.TemporaryDirectory();b.smoke(b.HOME/'desktop-build'/'stage',b.Path(tmp.name));print('EXE OK')"),
];

for (const [index, command] of examples.entries()) {
  test('Codex 内嵌 Python 正常测试遵循房间权限 ' + index, () => {
    assert.equal(decide(command).decision, 'allow');
    assert.equal(decide(command, 'auto').decision, 'prompt');
    assert.equal(decide(command, 'full', false).decision, 'deny');
  });
}

test('保留真实命令、保护路径和脚本外的检查', () => {
  for (const command of [
    pipe("import os\nos.system('gemini')"), inline("import os;os.system('codex-me')"),
    pipe("import subprocess\nsubprocess.run(('agy','test'))"),
    inline("import subprocess;subprocess.run(['claude','--version'])"),
    pipe("print('codex' in ('codex','other'))\nimport os\nos.system('agy')"),
    examples[0] + '; claude-gala', examples[1] + '; git push origin main',
  ]) assert.equal(decide(command).rule, 'R3', command);
  for (const command of [examples[0] + '; cat .env', examples[1] + '; cat C:\\Windows\\system.ini',
    pipe("print(open('.env').read())"), inline("import os;print(open('.env').read())")]) {
    assert.equal(decide(command).decision, 'deny', command);
  }
});

test('其他解释器和真实盘符仍独立判定', () => {
  assert.equal(decide(pipe("with stream as f:\r\n    print(key in ('codex', 'other'))")).decision, 'allow');
  assert.equal(decide(pipe("print('ok')") + '; Get-Content R:').rule, 'R1');
  assert.equal(decide(wrap("@'\n(gemini)\n'@ | pwsh -Command -")).rule, 'R3');
  assert.equal(decide(inline("import os;print('ok')") + '; Get-Content .env').rule, 'R2');
});

test('字面子命令沿用原规则，动态子命令进入审批且不覆盖硬拒绝', () => {
  for (const build of [inline, pipe]) {
    assert.equal(decide(build("os.system('git push origin main')")).rule, 'R3');
    assert.equal(decide(build("subprocess.run(['git', 'push'])")).rule, 'R3');
    assert.equal(decide(build("pathlib.Path('.env').read_text()")).rule, 'R2');
    assert.equal(decide(build("subprocess.run(['git', 'status'])")).decision, 'allow');
    const command = build("subprocess.run(args)");
    assert.equal(decide(command).decision, 'prompt');
    assert.equal(decide(build("subprocess.run(['git'] + args)")).decision, 'prompt');
    assert.equal(decide(command, 'full', false).decision, 'deny');
    assert.equal(decide(command + '; git push').rule, 'R3');
  }
});

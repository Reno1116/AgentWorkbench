import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { galax } from '../lib/control/adapters/galax.mjs';
import { validateGalaxOptions } from '../lib/control/galax-core.mjs';
import { galaxCommands } from '../lib/control/galax/index.mjs';
import { ControlError } from '../lib/control/security.mjs';
import { temporaryData } from '../tools/control-smoke.mjs';

const dir = resolve('fixture output');
const prompt = 'words & | " 中文';
const [front, left, back, right, audio, video] = ['the front.png', 'left.png', 'back.png', 'right.png', 'sound.wav', 'clip.mp4']
  .map(name => resolve('fixture input', name));
const assetId = 'asset_123';
const model = 'fixture-model';
const output = ['--output-dir', dir, '--wait', '--jsonl', '--no-input'];
const modelArgs = ['--model', model];
const inputError = message => new ControlError(400, 'INVALID_INPUT', message);
const build = (options, paths = []) => galaxCommands[options.modality]({
  prompt, dir, options, attachments: paths.map(absPath => ({ absPath })),
});

test('P3 options validate and retain each supported field', () => {
  const valid = [
    { modality: 'image' },
    ...['generate', 'multiview-generate', 'multiview-edit', 'layer-decompose', 'enhance']
      .map(intent => ({ modality: 'image', intent })),
    { modality: 'video', intent: 'enhance', assetId },
    { modality: 'video', intent: 'generate', mode: 'upgrade', draftJobId: 'draft_123', resolution: '4K', model },
    ...['text_to_audio', 'reference_to_audio', 'audio_separation', 'video_dubbing']
      .map(audioMode => ({ modality: 'audio', audioMode })),
    ...['glb', 'fbx', 'obj'].map(exportFormat => ({ modality: 'model_3d', exportFormat })),
    ...['retopo', 'convert', 'rig'].map(operation => ({ modality: 'model_3d', intent: 'operation', operation, assetId })),
    { modality: 'assets', intent: 'upload' },
    { modality: 'assets', intent: 'download', assetId: 'A'.repeat(64), mode: 'draft' },
  ];
  for (const options of valid) {
    const value = validateGalaxOptions(options, inputError);
    assert.equal(value.mode, options.mode ?? 'draft');
    assert.equal(value.intent, options.intent ?? 'generate');
    for (const [key, expected] of Object.entries(options)) assert.equal(value[key], expected);
  }
  for (const options of [
    null, [], {}, { modality: 'constructor' }, { modality: ['image'] }, { modality: '3d' },
    { modality: 'image', intent: 'upload' }, { modality: 'image', intent: null }, { modality: 'assets' },
    { modality: 'audio', mode: 'upgrade' }, { modality: 'image', mode: null },
    { modality: 'audio', audioMode: 'text-to-audio' }, { modality: 'audio', audioMode: ['text_to_audio'] },
    { modality: 'model_3d', exportFormat: 'GLB' }, { modality: 'model_3d', exportFormat: 'zip' },
    { modality: 'model_3d', intent: 'operation', operation: 'retopology' },
    { modality: 'model_3d', intent: 'operation', operation: '' },
    ...['./badid', 'short', 'A'.repeat(65), 123456, null].map(assetId => ({ modality: 'video', intent: 'enhance', assetId })),
    { modality: 'image', model: 'a; b' }, { modality: 'video', mode: 'upgrade' },
    { modality: 'video', mode: 'upgrade', draftJobId: '../bad' }, { modality: 'video', resolution: '4K' },
  ]) assert.throws(() => validateGalaxOptions(options, inputError), { statusCode: 400 });
});

test('P3 argv snapshots and modality deadlines', () => {
  const snapshots = [
    [{ modality: 'image', intent: 'multiview-generate' }, [front],
      ['image', 'multiview-generate', '--reference', front, ...output], 180_000],
    [{ modality: 'image', intent: 'multiview-edit', model }, [front, left, back, right],
      ['image', 'multiview-edit', '--reference', 'front=' + front, '--reference', 'left=' + left,
        '--reference', 'back=' + back, '--reference', 'right=' + right, ...output, ...modelArgs,
        '--view-prompt', 'front=' + prompt, '--view-prompt', 'left=' + prompt,
        '--view-prompt', 'back=' + prompt, '--view-prompt', 'right=' + prompt], 180_000],
    [{ modality: 'image', intent: 'layer-decompose' }, [front],
      ['image', 'layer-decompose', front, '--output', join(dir, 'layers.zip'), '--wait', '--jsonl', '--no-input'], 180_000],
    [{ modality: 'image', intent: 'enhance', model }, [front],
      ['image', 'enhance', front, ...output, ...modelArgs], 180_000],
    [{ modality: 'video', intent: 'enhance', assetId }, [],
      ['video', 'enhance', 'asset:' + assetId, ...output], 600_000],
    [{ modality: 'video', intent: 'enhance' }, [video], ['video', 'enhance', video, ...output], 600_000],
    [{ modality: 'audio', model: 'suno-v6' }, [],
      ['audio', 'generate', '--prompt', prompt, ...output, '--model', 'suno-v6'], 240_000],
    [{ modality: 'audio', audioMode: 'text_to_audio' }, [],
      ['audio', 'generate', '--prompt', prompt, ...output,
        '--model', 'doubao-seed-audio-1-5-261128', '--mode', 'text_to_audio'], 240_000],
    [{ modality: 'audio', audioMode: 'reference_to_audio', model }, [audio],
      ['audio', 'generate', '--prompt', prompt, ...output, ...modelArgs,
        '--mode', 'reference_to_audio', '--reference', 'reference_audio=' + audio], 240_000],
    [{ modality: 'audio', audioMode: 'audio_separation', model }, [audio],
      ['audio', 'generate', '--prompt', prompt, ...output, ...modelArgs,
        '--mode', 'audio_separation', '--reference', 'separate_audio=' + audio], 240_000],
    [{ modality: 'audio', audioMode: 'video_dubbing', model, assetId }, [],
      ['audio', 'generate', ...output, ...modelArgs, '--mode', 'video_dubbing',
        '--reference-asset', 'dubbing_video=' + assetId, '--param', 'dubbing_config={"target_language":"en"}'], 240_000],
    [{ modality: 'model_3d', exportFormat: 'glb', model }, [],
      ['3d', 'generate', '--mode', 'text_to_model', '--prompt', prompt, ...output, ...modelArgs,
        '--param', 'export_format=GLB'], 600_000],
    [{ modality: 'model_3d', intent: 'operation', operation: 'retopo', assetId }, [],
      ['3d', 'operation', '--operation', 'retopology', '--asset-id', assetId, ...output, '--model', 'tripo-retopology-v3.0'], 600_000],
    [{ modality: 'model_3d', intent: 'operation', operation: 'convert', assetId, exportFormat: 'fbx' }, [],
      ['3d', 'operation', '--operation', 'convert', '--asset-id', assetId, ...output,
        '--model', 'tripo-convert', '--param', 'format=FBX'], 600_000],
    [{ modality: 'model_3d', intent: 'operation', operation: 'rig', assetId }, [],
      ['3d', 'operation', '--operation', 'rig', '--asset-id', assetId, ...output, '--model', 'tripo-rig-v3.0'], 600_000],
    [{ modality: 'assets', intent: 'upload' }, [front],
      ['assets', 'upload', front, '--kind', 'image', '--json', '--no-input'], 60_000],
    [{ modality: 'assets', intent: 'download', assetId }, [],
      ['assets', 'download', '--output', join(dir, 'asset.bin'), '--json', '--no-input', '--', assetId], 60_000],
  ];
  for (const [options, paths, args, timeoutMs] of snapshots) {
    const command = build(options, paths);
    assert.deepEqual(command.args, args);
    assert.equal(command.timeoutMs, timeoutMs);
    assert.match(command.summary, /^Galax /);
  }
});

async function dispatch(adapter, galaxOptions, paths = []) {
  const events = [];
  for await (const event of adapter.dispatch({ text: '@galax ' + prompt, galaxOptions,
    attachments: paths.map(absPath => ({ absPath })) })) events.push(event);
  return events.at(-1);
}

test('missing or wrong-kind inputs reject before any CLI process is started', async t => {
  const temp = await temporaryData();
  t.after(temp.remove);
  let spawns = 0;
  const adapter = galax({ dataRoot: temp.directory, spawnImpl() { spawns++; throw new Error('unexpected spawn'); } });
  for (const [options, paths, message] of [
    [{ modality: 'image', intent: 'multiview-generate' }, [], /附件图片/],
    [{ modality: 'image', intent: 'multiview-edit' }, [], /四张图片/],
    [{ modality: 'image', intent: 'layer-decompose' }, [], /附件图片/],
    [{ modality: 'image', intent: 'enhance' }, [video], /附件图片/],
    [{ modality: 'video', intent: 'enhance' }, [front], /视频附件或素材 ID/],
    [{ modality: 'audio', audioMode: 'audio_separation' }, [], /音频附件或素材 ID/],
    [{ modality: 'audio', audioMode: 'video_dubbing' }, [front], /视频附件或素材 ID/],
    [{ modality: 'model_3d', intent: 'operation', operation: 'retopo' }, [], /操作并提供素材 ID/],
    [{ modality: 'model_3d', intent: 'operation', assetId }, [], /操作并提供素材 ID/],
    [{ modality: 'assets', intent: 'upload' }, [], /附件/],
    [{ modality: 'assets', intent: 'download' }, [], /需要素材 ID/],
  ]) {
    assert.throws(() => build(options, paths), { statusCode: 400 });
    const result = await dispatch(adapter, options, paths);
    assert.equal(result.type, 'error');
    assert.equal(result.statusCode, 400);
    assert.match(result.message, message);
  }
  assert.equal(spawns, 0);
});

test('adapter uses shell-free argv, stages 3D references and collects every supported output', async t => {
  const temp = await temporaryData();
  t.after(temp.remove);
  for (const [key, value] of Object.entries({ GALA_UID: 'p3-fixture-uid', GALA_MCP_TOKEN: 'p3-fixture-token' })) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }
  const calls = [];
  const files = ['front.png', 'reference.webm', 'take.mp3', 'take.wav', 'take.m4a', 'take.ogg', 'layers.zip',
    'mesh.glb', 'mesh.gltf', 'mesh.fbx', 'mesh.obj', 'mesh.stl', 'internal.json'];
  const adapter = galax({ dataRoot: temp.directory, spawnImpl(command, args, options) {
    assert.equal(command, 'art-cli');
    assert.equal(options.shell, false);
    assert.ok(Array.isArray(args) && args.every(arg => typeof arg === 'string'));
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    queueMicrotask(async () => {
      try {
        let data = {};
        if (args[0] !== '--version') calls.push(args);
        if (args[1] === 'upload') data = { asset_id: assetId };
        if (args[1] === 'download') {
          await writeFile(args[args.indexOf('--output') + 1], 'audio fixture');
          data = { asset: { content_type: 'audio/wav' } };
        }
        if (args[0] === '3d') {
          const dir = args[args.indexOf('--output-dir') + 1];
          await Promise.all(files.map(filename => writeFile(join(dir, filename), filename)));
        }
        child.stdout.end(args[0] === '--version' ? 'fixture' : JSON.stringify({ ok: true, data }, null, args[0] === 'assets' ? 2 : 0));
        child.stderr.end();
        child.emit('close', 0);
      } catch (error) { child.emit('error', error); }
    });
    return child;
  } });
  const uploaded = await dispatch(adapter, { modality: 'assets', intent: 'upload' }, [front]);
  assert.equal(uploaded.galax.remoteAssetId, assetId);
  assert.match(uploaded.text, new RegExp(assetId));
  assert.deepEqual(uploaded.galax.artifacts, []);
  const downloaded = await dispatch(adapter, { modality: 'assets', intent: 'download', assetId });
  assert.deepEqual(downloaded.galax.artifacts.map(({ filename, kind }) => [filename, kind]), [['asset.wav', 'audio']]);
  const model3d = await dispatch(adapter, { modality: 'model_3d' }, [front]);
  assert.equal(model3d.type, 'done', JSON.stringify(model3d));
  assert.deepEqual(calls[2], ['assets', 'upload', front, '--kind', 'image', '--json', '--no-input']);
  assert.deepEqual(calls[3].slice(-2), ['--asset-id', assetId]);
  assert.equal(calls[3][calls[3].indexOf('--prompt') + 1], prompt);
  const kinds = Object.fromEntries(model3d.galax.artifacts.map(({ filename, kind }) => [filename, kind]));
  assert.deepEqual(kinds, {
    'front.png': 'image', 'reference.webm': 'video', 'take.mp3': 'audio', 'take.wav': 'audio',
    'take.m4a': 'audio', 'take.ogg': 'audio', 'layers.zip': 'zip', 'mesh.glb': 'model3d',
    'mesh.gltf': 'model3d', 'mesh.fbx': 'model3d', 'mesh.obj': 'model3d', 'mesh.stl': 'model3d',
  });
});

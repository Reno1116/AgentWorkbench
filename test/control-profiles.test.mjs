import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { startFixture, temporaryData } from '../tools/control-smoke.mjs';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC';
const jpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCLAGVxf//Z';
const webp = 'data:image/webp;base64,UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=';

function sizedPng(bytes) {
  const data = Buffer.alloc(bytes);
  Buffer.from(png.split(',')[1], 'base64').copy(data);
  return 'data:image/png;base64,' + data.toString('base64');
}

async function setup(t, { extraMembers = [] } = {}) {
  const tmp = await temporaryData();
  let wire;
  t.after(async () => {
    await wire?.close();
    await tmp.remove();
  });
  const control = join(tmp.directory, 'control');
  if (extraMembers.length) {
    await mkdir(control);
    await writeFile(join(control, 'adapters.json'), JSON.stringify({ schema: 1, members: extraMembers }));
  }
  wire = await startFixture(tmp.directory);
  const boot = await wire.bootstrap();
  const patch = body => wire.write('/settings', boot.token, body, { method: 'PATCH' });
  const profiles = memberProfiles => patch({ memberProfiles });
  const detail = async id => {
    const response = await wire.request(`/api/control/rooms/${id}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  return { wire, boot, patch, profiles, detail, file: join(control, 'settings.json') };
}

test('profiles round-trip PNG, JPEG and WebP with original bootstrap and room identities', async t => {
  const { wire, boot, profiles, detail, file } = await setup(t);
  const room = await wire.create(boot.token);
  const originalDetail = await detail(room.id);
  const name = '⚽🧤'.repeat(12);
  const expected = { 'claude-gala': { name, avatar: png }, 'codex-me': { avatar: jpeg }, glm: { avatar: webp } };
  const response = await profiles({ ...expected, 'claude-gala': { name: `  ${name}  `, avatar: png } });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).settings.memberProfiles, expected);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).memberProfiles, expected);
  const refreshed = await wire.bootstrap();
  assert.deepEqual(refreshed.settings.memberProfiles, expected);
  for (const [before, after] of [[boot, refreshed], [originalDetail, await detail(room.id)]]) {
    assert.deepEqual(after.members, before.members.map(member => {
      const profile = expected[member.id];
      return {
        ...member,
        ...(profile?.name && { displayName: profile.name }),
        ...(profile?.avatar && { avatar: profile.avatar }),
      };
    }));
  }
});

test('invalid profiles and oversized payloads fail atomically', async t => {
  // 用额外的合法成员让头像总量超过上限，同时保留单个头像的合法大小。
  const { wire, boot, patch, profiles, file } = await setup(t, {
    extraMembers: [{ id: 'profile-fixture', enabled: false, command: 'codex-me', parser: 'codex-me' }],
  });
  assert.equal((await profiles({ 'claude-gala': { name: '原名字', avatar: png } })).status, 200);
  const before = await readFile(file, 'utf8');
  for (const [label, invalid] of Object.entries({
    svg: { avatar: 'data:image/svg+xml;base64,PHN2Zy8+' },
    forgedMime: { avatar: png.replace('image/png', 'image/gif') },
    magicMismatch: { avatar: png.replace('image/png', 'image/jpeg') },
    badWebp: { avatar: 'data:image/webp;base64,UklGRgAAAAA=' },
    tooManyBytes: { avatar: sizedPng(48 * 1024 + 1) },
    tooLongUrl: { avatar: sizedPng(48 * 1024) },
    nonBase64: { avatar: 'data:image/png;base64,***' },
    invalidPadding: { avatar: png + '===' },
    longName: { name: '🧤'.repeat(25) },
    controlCharacter: { name: '正常\u0000名称' },
    trailingControl: { name: '名称\n' },
    blankAfterTrim: { name: '   ' },
  })) {
    assert.equal((await profiles({ 'codex-me': { name: '不可落盘' }, 'claude-gala': invalid })).status, 400, label);
    assert.equal(await readFile(file, 'utf8'), before, label);
  }
  assert.equal((await profiles({ 'unregistered-member': { name: '未知成员' } })).status, 400);
  assert.equal((await profiles(null)).status, 400);
  const largeAvatar = sizedPng(49134);
  assert.equal((await profiles({ glm: { avatar: largeAvatar } })).status, 200);
  const beforeAggregate = await readFile(file, 'utf8');
  const oversized = Object.fromEntries(boot.members.map(({ id }) => [id, { avatar: largeAvatar }]));
  assert.ok(Buffer.byteLength(JSON.stringify(oversized)) > 512 * 1024);
  assert.equal((await profiles(oversized)).status, 400);
  assert.equal((await patch({ memberProfiles: { glm: { avatar: 'x'.repeat(1024 * 1024) } } })).status, 413);
  assert.equal((await wire.write('/rooms', boot.token, { title: 'x'.repeat(4096) })).status, 413);
  assert.equal(await readFile(file, 'utf8'), beforeAggregate);
});

test('profile patches merge per field and remove empty entries', async t => {
  const { boot, patch, profiles } = await setup(t);
  async function expect(response, memberProfiles) {
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).settings.memberProfiles, memberProfiles);
  }
  await expect(await profiles({ glm: { name: '显示名' } }), { glm: { name: '显示名' } });
  await expect(await profiles({ glm: { avatar: webp }, 'codex-me': { name: '另一个成员' } }),
    { glm: { name: '显示名', avatar: webp }, 'codex-me': { name: '另一个成员' } });
  await expect(await profiles({ glm: { name: '新名字' }, 'codex-me': { name: null } }), { glm: { name: '新名字', avatar: webp } });
  await expect(await patch({ dailyBudget: boot.settings.dailyBudget }), { glm: { name: '新名字', avatar: webp } });
  await expect(await profiles({ glm: { name: '' } }), { glm: { avatar: webp } });
  await expect(await profiles({ glm: { avatar: null } }), undefined);
});

test('stored profile corruption discards only the affected entries on read', async t => {
  const { wire, boot, detail, file } = await setup(t);
  const room = await wire.create(boot.token);
  const existing = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({
    ...existing,
    memberProfiles: {
      'claude-gala': { name: '这一条也回退', avatar: png.replace('image/png', 'image/jpeg') },
      'codex-me': { name: '仍然有效', avatar: jpeg },
      glm: 'corrupt',
      gemini: { name: '\u0085' },
      unknown: { name: '未知成员' },
    },
  }));
  const before = await readFile(file, 'utf8');
  const refreshed = await wire.bootstrap();
  assert.deepEqual(refreshed.settings.memberProfiles, { 'codex-me': { name: '仍然有效', avatar: jpeg } });
  for (const result of [refreshed, await detail(room.id)]) {
    const claude = result.members.find(member => member.id === 'claude-gala');
    assert.equal(claude.label, boot.members.find(member => member.id === claude.id).label);
    assert.equal(claude.displayName, undefined);
    assert.equal(claude.avatar, undefined);
    const codex = result.members.find(member => member.id === 'codex-me');
    assert.equal(codex.displayName, '仍然有效');
    assert.equal(codex.avatar, jpeg);
  }
  assert.equal(await readFile(file, 'utf8'), before);
});

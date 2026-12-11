import { ControlError } from './security.mjs';

const avatarPattern = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+=*)$/u;
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const jpeg = Buffer.from([0xff, 0xd8, 0xff]);
const riff = Buffer.from('RIFF');
const webp = Buffer.from('WEBP');
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalidProfile = () => new ControlError(400, 'INVALID_INPUT', '成员头像或显示名无效');
const fits = profiles => Buffer.byteLength(JSON.stringify(profiles)) <= 512 * 1024;

function validAvatar(value) {
  if (typeof value !== 'string' || value.length > 64 * 1024) return false;
  const match = avatarPattern.exec(value);
  if (!match || match[0] !== value) return false;
  const [, mime, encoded] = match;
  const bytes = Buffer.from(encoded, 'base64');
  const canonical = bytes.toString('base64');
  if (bytes.length > 48 * 1024 || (encoded !== canonical && encoded !== canonical.replace(/=+$/u, ''))) return false;
  if (mime === 'png') return bytes.subarray(0, 4).equals(png);
  if (mime === 'jpeg') return bytes.subarray(0, 3).equals(jpeg);
  return bytes.subarray(0, 4).equals(riff) && bytes.subarray(8, 12).equals(webp);
}

function validateEntry(value, clearing = false) {
  if (!isRecord(value) || Object.keys(value).some(key => key !== 'name' && key !== 'avatar')) throw invalidProfile();
  const entry = {};
  if (Object.hasOwn(value, 'name')) {
    const { name } = value;
    if (clearing && (name === '' || name === null)) entry.name = null;
    else {
      if (typeof name !== 'string' || /\p{Cc}/u.test(name)) throw invalidProfile();
      const trimmed = name.trim();
      if (!trimmed || [...trimmed].length > 24) throw invalidProfile();
      entry.name = trimmed;
    }
  }
  if (Object.hasOwn(value, 'avatar')) {
    if (!(clearing && value.avatar === null) && !validAvatar(value.avatar)) throw invalidProfile();
    entry.avatar = value.avatar;
  }
  return entry;
}

export function sanitizeProfiles(value, members) {
  if (!isRecord(value)) return {};
  const profiles = new Map();
  for (const [id, raw] of Object.entries(value)) {
    if (!members.has(id)) continue;
    try {
      const entry = validateEntry(raw);
      if (entry.name || entry.avatar) profiles.set(id, entry);
    } catch (error) {
      if (error?.code !== 'INVALID_INPUT') throw error;
    }
    if (!fits(Object.fromEntries(profiles))) profiles.delete(id);
  }
  return Object.fromEntries(profiles);
}

export function mergeProfiles(current, patch, members) {
  if (!isRecord(patch)) throw invalidProfile();
  const profiles = new Map(Object.entries(current));
  for (const [id, raw] of Object.entries(patch)) {
    if (!members.has(id)) throw new ControlError(400, 'INVALID_INPUT', '自定义资料包含未登记的成员');
    const entry = { ...profiles.get(id), ...validateEntry(raw, true) };
    if (!entry.name) delete entry.name;
    if (!entry.avatar) delete entry.avatar;
    if (entry.name || entry.avatar) profiles.set(id, entry);
    else profiles.delete(id);
  }
  const next = Object.fromEntries(profiles);
  if (!fits(next)) throw new ControlError(400, 'INVALID_INPUT', '成员自定义资料总大小超过限制');
  return next;
}

export function applyProfile(member, profiles) {
  const profile = Object.hasOwn(profiles ?? {}, member.id) ? profiles[member.id] : undefined;
  return {
    ...member,
    ...(profile?.name && { displayName: profile.name }),
    ...(profile?.avatar && { avatar: profile.avatar }),
  };
}

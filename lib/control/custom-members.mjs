import { randomBytes } from 'node:crypto';
import { adapterIdentities } from './adapters/index.mjs';
import { PROVIDER_SPECS } from './providers.mjs';
import { ControlError, memberIdPattern, modelPattern, providerBaseUrl, safePath } from './security.mjs';
import { readControlFile, writeAtomic } from './store.mjs';

const customIdPattern = /^c-[a-z0-9-]{1,40}$/;
const envPattern = /^[A-Z][A-Z0-9_]{0,63}$/;
const fields = ['id', 'label', 'protocol', 'templateId', 'vendor', 'baseUrl', 'authMode', 'apiKeyEnv',
  'model', 'effort', 'enabled', 'createdAt', 'updatedAt'];
const empty = () => ({ schema: 1, members: [], tombstones: {} });
const invalid = () => new ControlError(400, 'INVALID_INPUT', '自定义成员配置无效');
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = id => typeof id === 'string' && customIdPattern.test(id) && memberIdPattern.test(id);
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
const validVendor = value => typeof value === 'string' && Boolean(value.trim()) && !/\p{Cc}/u.test(value);

function normalizeLabel(value) {
  if (typeof value !== 'string' || /\p{Cc}/u.test(value)) throw invalid();
  const label = value.trim();
  if (!label || Array.from(label).length > 32) throw invalid();
  return label;
}

function normalizeRecord(record) {
  if (!isRecord(record) || Object.keys(record).some(key => !fields.includes(key))) throw invalid();
  const { id, label, protocol, templateId, vendor, baseUrl, authMode, apiKeyEnv, model, effort, enabled, createdAt, updatedAt } = record;
  if (!validId(id) || !['openai', 'anthropic'].includes(protocol)
    || (templateId !== null && typeof templateId !== 'string') || !validVendor(vendor)
    || !['stored', 'env'].includes(authMode)
    || (authMode === 'stored' ? apiKeyEnv !== null
      : typeof apiKeyEnv !== 'string' || !envPattern.test(apiKeyEnv) || !apiKeyEnv.endsWith('_KEY'))
    || typeof model !== 'string' || !modelPattern.test(model)
    || ![null, 'low', 'medium', 'high'].includes(effort) || typeof enabled !== 'boolean'
    || !validTime(createdAt) || !validTime(updatedAt)) throw invalid();
  return { id, label: normalizeLabel(label), protocol, templateId, vendor: vendor.trim(),
    baseUrl: providerBaseUrl(baseUrl, 'public'), authMode, apiKeyEnv, model, effort, enabled, createdAt, updatedAt };
}

export function createCustomMembers(store, { now = Date.now } = {}) {
  const file = () => safePath(store.dataRoot, 'custom-members.json');
  const at = () => new Date(now()).toISOString();
  const reserved = () => adapterIdentities(store);
  function validateDocument(doc) {
    if (!isRecord(doc) || doc.schema !== 1 || !Array.isArray(doc.members) || !isRecord(doc.tombstones)
      || Object.keys(doc).some(key => !['schema', 'members', 'tombstones'].includes(key))) throw invalid();
    const builtins = reserved();
    const ids = new Set([...builtins.keys(), ...Object.keys(PROVIDER_SPECS)]);
    const labels = new Set([...builtins.values()].map(label => label.trim().toLowerCase()));
    const members = doc.members.map(record => {
      const member = normalizeRecord(record);
      const label = member.label.toLowerCase();
      if (ids.has(member.id) || labels.has(label) || Object.hasOwn(doc.tombstones, member.id)) throw invalid();
      ids.add(member.id);
      labels.add(label);
      return member;
    });
    const removed = Object.entries(doc.tombstones).map(([id, entry]) => {
      if (!validId(id) || !isRecord(entry) || Object.keys(entry).some(key => !['label', 'vendor', 'removedAt'].includes(key))
        || !validVendor(entry.vendor) || !validTime(entry.removedAt)) throw invalid();
      return [id, { label: normalizeLabel(entry.label), vendor: entry.vendor.trim(), removedAt: entry.removedAt }];
    });
    removed.sort(([, a], [, b]) => a.removedAt.localeCompare(b.removedAt));
    return { schema: 1, members, tombstones: Object.fromEntries(removed.slice(-500)) };
  }

  function read() {
    try {
      const bytes = readControlFile(file());
      return bytes ? validateDocument(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))) : empty();
    } catch {
      console.warn('自定义成员配置无法读取，已跳过 custom-members.json');
      return empty();
    }
  }

  function saveAll(doc) {
    const checked = validateDocument(doc);
    writeAtomic(file(), JSON.stringify(checked, null, 2) + '\n');
    return checked;
  }

  function validateRecord(record) {
    const doc = read();
    const member = normalizeRecord(record);
    doc.members = doc.members.filter(entry => entry.id !== member.id);
    doc.members.push(member);
    validateDocument(doc);
    return member;
  }

  function generateId(slug, existingIds = []) {
    const doc = read();
    const taken = new Set([...reserved().keys(), ...Object.keys(PROVIDER_SPECS), ...existingIds,
      ...doc.members.map(({ id }) => id), ...Object.keys(doc.tombstones)]);
    const stem = String(slug ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32).replace(/^-|-$/g, '') || 'member';
    let id;
    do { id = 'c-' + stem + '-' + randomBytes(3).toString('hex'); } while (taken.has(id));
    return id;
  }

  function add(record) {
    const doc = read();
    const timestamp = at();
    const member = normalizeRecord({ vendor: 'custom', createdAt: timestamp, updatedAt: timestamp, ...record });
    doc.members.push(member);
    saveAll(doc);
    return member;
  }

  function update(id, patch) {
    const doc = read();
    const index = doc.members.findIndex(member => member.id === id);
    if (index === -1) return undefined;
    if (!isRecord(patch) || ['id', 'createdAt', 'updatedAt'].some(key => Object.hasOwn(patch, key))) throw invalid();
    const member = normalizeRecord({ ...doc.members[index], ...patch, updatedAt: at() });
    doc.members[index] = member;
    saveAll(doc);
    return member;
  }

  function remove(id, tombstoneLabel) {
    const doc = read();
    const member = doc.members.find(entry => entry.id === id);
    if (!member) return undefined;
    doc.members = doc.members.filter(entry => entry.id !== id);
    const tombstone = { label: normalizeLabel(tombstoneLabel ?? member.label), vendor: member.vendor, removedAt: at() };
    doc.tombstones[id] = tombstone;
    saveAll(doc);
    return tombstone;
  }

  return { list: () => read().members, get: id => read().members.find(member => member.id === id),
    tombstones: () => read().tombstones, saveAll, generateId, add, update, remove, validateRecord };
}

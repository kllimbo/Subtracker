import { cleanAlerts, standardAlerts, validHour } from '../core/alerts.js';
import { SUPPORTED_CURRENCIES, trashLifetime } from '../core/config.js';
import { normalizeWebUrl } from '../catalog/services.js';
import { isValidDateKey } from '../subscriptions/dates.js';
import { validInterval } from '../subscriptions/interval.ts';
import { same } from './changes.js';
import { SYNCED_PREF_KEYS, resolveTimezone } from './session.ts';

export const SUB_SYNC_FIELDS = [
  'name',
  'price',
  'currency',
  'status',
  'period',
  'next',
  'billingDay',
  'interval',
  'auto',
  'comment',
  'alerts',
  'endDate',
  'trialEnd',
  'archived',
  'icon',
  'iconSha256',
  'url',
  'catalogId',
  'catalogNameLocalized',
];
export const CATALOG_SYNC_FIELDS = ['name', 'url', 'logo', 'icon', 'iconSha256'];
export const PREF_SYNC_FIELDS = [...SYNCED_PREF_KEYS, 'timezone'];

const SUB_NULLABLE = new Set(['interval', 'billingDay']);
const VALID_STATUSES = new Set(['active', 'trial', 'cancelled', 'done']);
const VALID_PERIODS = new Set(['week', 'month', 'year', 'once', 'other']);
const VALID_CURRENCIES = new Set(SUPPORTED_CURRENCIES);
const HEX_64 = /^[a-f0-9]{64}$/;
const SAFE_ID = /^[\w.:-]{1,200}$/;
// eslint-disable-next-line no-control-regex
const UNSAFE_ICON = /[:\\\x00-\x1f]|^\/\/|\.\./;
// eslint-disable-next-line no-control-regex
const UNSAFE_URL_CHARS = /[\s\\\x00-\x1f]/;
const LONE_SURROGATE = /\p{Cs}/u;

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replaceAll('\0', '').replace(LONE_SURROGATE, '').slice(0, max);
}

function cleanIcon(value) {
  const cleaned = cleanText(value, 100);
  return UNSAFE_ICON.test(cleaned) ? '' : cleaned;
}

function cleanUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const normalized = normalizeWebUrl(value);
  if (!normalized || normalized.length > 2048 || UNSAFE_URL_CHARS.test(normalized)) return '';
  try {
    const parsed = new URL(normalized);
    if (parsed.username || parsed.password) return '';
    return normalized;
  } catch {
    return '';
  }
}

function cleanDate(value) {
  return typeof value === 'string' && isValidDateKey(value) ? value : '';
}

function cleanHash(value) {
  return typeof value === 'string' && HEX_64.test(value) ? value : '';
}

export function isValidSyncId(value) {
  return typeof value === 'string' && SAFE_ID.test(value);
}

export function recordKey(entity, id) {
  return `${entity}:${id}`;
}

export function toServerSubscription(sub) {
  if (!sub || typeof sub !== 'object') return null;
  const name = cleanText(sub.name, 240).trim();
  if (!name) return null;
  const rawPrice = Number(sub.price);
  const price =
    Number.isFinite(rawPrice) && rawPrice >= 0 && rawPrice <= Number.MAX_SAFE_INTEGER ? rawPrice : 0;
  const out = {
    name,
    price,
    currency: VALID_CURRENCIES.has(sub.currency) ? sub.currency : 'RUB',
    status: VALID_STATUSES.has(sub.status) ? sub.status : 'active',
    period: VALID_PERIODS.has(sub.period) ? sub.period : 'month',
    next: cleanDate(sub.next),
    auto: Boolean(sub.auto),
    comment: cleanText(sub.comment, 4096),
    alerts: cleanAlerts(sub.alerts),
    endDate: cleanDate(sub.endDate),
    trialEnd: cleanDate(sub.trialEnd),
    archived: Boolean(sub.archived),
    icon: cleanIcon(sub.icon),
    iconSha256: cleanHash(sub.iconSha256),
    url: cleanUrl(sub.url),
    catalogId: cleanText(sub.catalogId, 200),
    catalogNameLocalized: Boolean(sub.catalogNameLocalized),
  };
  if (validInterval(sub.interval)) out.interval = Number(sub.interval);
  const billingDay = Number(sub.billingDay);
  if (Number.isSafeInteger(billingDay) && billingDay >= 1 && billingDay <= 31) {
    out.billingDay = billingDay;
  }
  return out;
}

export function toServerCatalog(item) {
  if (!item || typeof item !== 'object') return null;
  const name = cleanText(item.name, 240).trim();
  if (!name) return null;
  const out = {
    name,
    url: cleanUrl(item.url),
    logo: cleanIcon(item.logo),
    iconSha256: cleanHash(item.iconSha256),
  };
  if (typeof item.icon === 'string') out.icon = cleanIcon(item.icon);
  return out;
}

export function toServerPreferences(snapshot) {
  return {
    currency: VALID_CURRENCIES.has(snapshot.currency) ? snapshot.currency : 'RUB',
    defaultAlerts: Array.isArray(snapshot.defaultAlerts)
      ? cleanAlerts(snapshot.defaultAlerts)
      : [...standardAlerts],
    showPeriod: Boolean(snapshot.showPeriod),
    showComment: Boolean(snapshot.showComment),
    showIcons: Boolean(snapshot.showIcons),
    reminderHour: validHour(snapshot.reminderHour),
    timezone: resolveTimezone(),
  };
}

export function diffFields(before, after, allowedKeys, nullableKeys = new Set()) {
  if (!after) return null;
  const patch = {};
  let changed = false;
  for (const key of allowedKeys) {
    const hasAfter = Object.hasOwn(after, key);
    const hasBefore = before ? Object.hasOwn(before, key) : false;
    if (!hasAfter) {
      if (hasBefore && nullableKeys.has(key)) {
        patch[key] = null;
        changed = true;
      }
      continue;
    }
    if (!hasBefore || !same(before[key], after[key])) {
      patch[key] = after[key];
      changed = true;
    }
  }
  return changed ? patch : null;
}

function makeOp(entity, action, id, baseVersion, data, clientUpdatedAt) {
  const op = {
    opId: crypto.randomUUID(),
    entity,
    action,
    clientUpdatedAt,
  };
  if (entity !== 'preferences') op.id = id;
  if (Number.isSafeInteger(baseVersion) && baseVersion >= 0) op.baseVersion = baseVersion;
  if (data !== undefined) op.data = data;
  return op;
}

export function buildOutboxOps(base, next, recordVersions = {}, prefsVersion = 0, now = Date.now()) {
  const ops = [];

  const baseSubs = new Map((base?.subscriptions || []).map((s) => [s.id, s]));
  const nextSubs = new Map((next?.subscriptions || []).map((s) => [s.id, s]));
  const baseTrash = new Map((base?.trash || []).map((row) => [row.entry?.id, row]).filter(([id]) => id));
  const nextTrash = new Map((next?.trash || []).map((row) => [row.entry?.id, row]).filter(([id]) => id));

  const subIds = new Set([
    ...baseSubs.keys(),
    ...nextSubs.keys(),
    ...baseTrash.keys(),
    ...nextTrash.keys(),
  ]);
  for (const id of subIds) {
    if (!isValidSyncId(id)) continue;
    const version = recordVersions[recordKey('subscription', id)];
    const prevSub = baseSubs.get(id);
    const currSub = nextSubs.get(id);
    const inPrevTrash = baseTrash.has(id);
    const inNextTrash = nextTrash.has(id);

    if (currSub) {
      const afterData = toServerSubscription(currSub);
      if (!afterData) continue;
      if (!prevSub) {
        ops.push(makeOp('subscription', 'upsert', id, version, afterData, now));
      } else {
        const beforeData = toServerSubscription(prevSub);
        const patch = diffFields(beforeData, afterData, SUB_SYNC_FIELDS, SUB_NULLABLE);
        if (patch) ops.push(makeOp('subscription', 'upsert', id, version, patch, now));
      }
    } else if (inNextTrash) {
      if (prevSub) ops.push(makeOp('subscription', 'delete', id, version, undefined, now));
    } else if (inPrevTrash || prevSub) {
      ops.push(makeOp('subscription', 'purge', id, version, undefined, now));
    }
  }

  const baseCatalog = new Map((base?.customCatalog || []).map((c) => [c.id, c]));
  const nextCatalog = new Map((next?.customCatalog || []).map((c) => [c.id, c]));
  const catalogIds = new Set([...baseCatalog.keys(), ...nextCatalog.keys()]);
  for (const id of catalogIds) {
    if (!isValidSyncId(id)) continue;
    const version = recordVersions[recordKey('catalog', id)];
    const prevItem = baseCatalog.get(id);
    const currItem = nextCatalog.get(id);
    if (currItem) {
      const afterData = toServerCatalog(currItem);
      if (!afterData) continue;
      if (!prevItem) {
        ops.push(makeOp('catalog', 'upsert', id, version, afterData, now));
      } else {
        const beforeData = toServerCatalog(prevItem);
        const patch = diffFields(beforeData, afterData, CATALOG_SYNC_FIELDS);
        if (patch) ops.push(makeOp('catalog', 'upsert', id, version, patch, now));
      }
    } else if (prevItem) {
      ops.push(makeOp('catalog', 'purge', id, version, undefined, now));
    }
  }

  const prevPrefs = toServerPreferences(base || {});
  const nextPrefs = toServerPreferences(next || {});
  const prefPatch = diffFields(prevPrefs, nextPrefs, SYNCED_PREF_KEYS);
  if (prefPatch) {
    if (
      Object.hasOwn(prefPatch, 'reminderHour') ||
      Object.hasOwn(prefPatch, 'defaultAlerts') ||
      !prefsVersion
    ) {
      prefPatch.timezone = nextPrefs.timezone;
    }
    ops.push(makeOp('preferences', 'upsert', undefined, prefsVersion, prefPatch, now));
  }

  return ops;
}

function hydrateLocalIconData(entityData, previousItem, mediaByHash) {
  const hash = cleanHash(entityData?.iconSha256);
  if (!hash) return '';
  if (previousItem?.iconSha256 === hash && previousItem?.iconData) return previousItem.iconData;
  return mediaByHash?.get(hash) || '';
}

function toLocalSubscription(id, data, previousItem, mediaByHash) {
  const sub = {
    id,
    name: typeof data.name === 'string' ? data.name : previousItem?.name || '',
    price: Number.isFinite(Number(data.price)) ? Number(data.price) : 0,
    currency: VALID_CURRENCIES.has(data.currency) ? data.currency : 'RUB',
    status: VALID_STATUSES.has(data.status) ? data.status : 'active',
    period: VALID_PERIODS.has(data.period) ? data.period : 'month',
    next: cleanDate(data.next),
    auto: Boolean(data.auto),
    comment: typeof data.comment === 'string' ? data.comment : '',
    alerts: Array.isArray(data.alerts) ? cleanAlerts(data.alerts) : [...standardAlerts],
    endDate: cleanDate(data.endDate),
    trialEnd: cleanDate(data.trialEnd),
    archived: Boolean(data.archived),
    icon: typeof data.icon === 'string' ? data.icon : '',
    iconSha256: cleanHash(data.iconSha256),
    iconData: hydrateLocalIconData(data, previousItem, mediaByHash),
    url: typeof data.url === 'string' ? data.url : '',
    catalogId: typeof data.catalogId === 'string' ? data.catalogId : '',
    catalogNameLocalized: Boolean(data.catalogNameLocalized),
  };
  if (validInterval(data.interval)) sub.interval = Number(data.interval);
  const billingDay = Number(data.billingDay);
  if (Number.isSafeInteger(billingDay) && billingDay >= 1 && billingDay <= 31) {
    sub.billingDay = billingDay;
  }
  return sub;
}

function toLocalCatalog(id, data, previousItem, mediaByHash) {
  const item = {
    id,
    name: typeof data.name === 'string' ? data.name : previousItem?.name || '',
    url: typeof data.url === 'string' ? data.url : '',
    logo: typeof data.logo === 'string' ? data.logo : '',
    iconSha256: cleanHash(data.iconSha256),
    iconData: hydrateLocalIconData(data, previousItem, mediaByHash),
  };
  if (typeof data.icon === 'string') item.icon = data.icon;
  return item;
}

export function applyServerDeltaToSnapshot(
  currentSnapshot,
  { records = [], preferences } = {},
  { now = Date.now(), mediaByHash = new Map(), recordVersions = {}, prefsVersion = 0 } = {},
) {
  const next = {
    ...currentSnapshot,
    subscriptions: currentSnapshot.subscriptions.slice(),
    customCatalog: currentSnapshot.customCatalog.slice(),
    trash: currentSnapshot.trash.slice(),
  };
  const nextVersions = { ...recordVersions };
  let nextPrefsVersion = prefsVersion;
  const changed = records.length > 0 || Boolean(preferences);

  const ordered = [...records].sort((a, b) => (a.seq || 0) - (b.seq || 0));
  for (const rec of ordered) {
    if (!rec || !rec.entity || !rec.id) continue;
    if (Number.isSafeInteger(rec.version)) {
      nextVersions[recordKey(rec.entity, rec.id)] = rec.version;
    }
    const deletedMs = rec.deletedAt ? Date.parse(rec.deletedAt) : null;
    const isDeleted = deletedMs !== null && Number.isFinite(deletedMs);
    const hasName = typeof rec.data?.name === 'string' && rec.data.name.trim().length > 0;

    if (rec.entity === 'subscription') {
      const subIdx = next.subscriptions.findIndex((s) => s.id === rec.id);
      const trashIdx = next.trash.findIndex((row) => row.entry?.id === rec.id);
      const previousItem =
        subIdx >= 0 ? next.subscriptions[subIdx] : trashIdx >= 0 ? next.trash[trashIdx].entry : null;

      if (!isDeleted && hasName) {
        const sub = toLocalSubscription(rec.id, rec.data, previousItem, mediaByHash);
        if (subIdx >= 0) next.subscriptions[subIdx] = sub;
        else next.subscriptions.push(sub);
        if (trashIdx >= 0) next.trash.splice(trashIdx, 1);
      } else if (isDeleted && hasName) {
        if (subIdx >= 0) next.subscriptions.splice(subIdx, 1);
        if (deletedMs + trashLifetime > now) {
          const entry = toLocalSubscription(rec.id, rec.data, previousItem, mediaByHash);
          const trashRow = {
            id: trashIdx >= 0 ? next.trash[trashIdx].id : rec.id,
            entry,
            deletedAt: deletedMs,
            index: trashIdx >= 0 ? next.trash[trashIdx].index : Math.max(0, subIdx),
          };
          if (trashIdx >= 0) next.trash[trashIdx] = trashRow;
          else next.trash.push(trashRow);
        } else if (trashIdx >= 0) {
          next.trash.splice(trashIdx, 1);
        }
      } else {
        if (subIdx >= 0) next.subscriptions.splice(subIdx, 1);
        if (trashIdx >= 0) next.trash.splice(trashIdx, 1);
      }
    } else if (rec.entity === 'catalog') {
      const idx = next.customCatalog.findIndex((c) => c.id === rec.id);
      const previousItem = idx >= 0 ? next.customCatalog[idx] : null;
      if (!isDeleted && hasName) {
        const item = toLocalCatalog(rec.id, rec.data, previousItem, mediaByHash);
        if (idx >= 0) next.customCatalog[idx] = item;
        else next.customCatalog.push(item);
      } else if (idx >= 0) {
        next.customCatalog.splice(idx, 1);
      }
    }
  }

  if (preferences && typeof preferences === 'object') {
    if (Number.isSafeInteger(preferences.version)) nextPrefsVersion = preferences.version;
    const data = preferences.data;
    if (data && typeof data === 'object') {
      for (const key of SYNCED_PREF_KEYS) {
        if (!Object.hasOwn(data, key)) continue;
        if (key === 'currency' && VALID_CURRENCIES.has(data.currency)) {
          next.currency = data.currency;
        } else if (key === 'defaultAlerts' && Array.isArray(data.defaultAlerts)) {
          next.defaultAlerts = cleanAlerts(data.defaultAlerts);
        } else if (key === 'reminderHour') {
          next.reminderHour = validHour(data.reminderHour);
        } else if (
          (key === 'showPeriod' || key === 'showComment' || key === 'showIcons') &&
          typeof data[key] === 'boolean'
        ) {
          next[key] = data[key];
        }
      }
    }
  }

  return {
    snapshot: next,
    recordVersions: nextVersions,
    prefsVersion: nextPrefsVersion,
    changed,
  };
}

export function buildMigrationPayload(localSnapshot, mode, migrationId = crypto.randomUUID()) {
  const subscriptions = [];
  for (const sub of localSnapshot?.subscriptions || []) {
    if (!isValidSyncId(sub?.id)) continue;
    const data = toServerSubscription(sub);
    if (!data) continue;
    subscriptions.push({ id: sub.id, ...data });
  }
  const customCatalog = [];
  for (const item of localSnapshot?.customCatalog || []) {
    if (!isValidSyncId(item?.id)) continue;
    const data = toServerCatalog(item);
    if (!data) continue;
    customCatalog.push({ id: item.id, ...data });
  }
  const payload = { migrationId, mode };
  if (mode !== 'keep_cloud') {
    payload.subscriptions = subscriptions;
    payload.customCatalog = customCatalog;
    payload.preferences = toServerPreferences(localSnapshot || {});
  }
  return payload;
}

export function parseIconDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl || dataUrl.length > 140000) return null;
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([a-z0-9+/]+={0,2})$/i.exec(dataUrl);
  if (!match) return null;
  const contentType = match[1].toLowerCase();
  const dataBase64 = match[2];
  try {
    const binary = atob(dataBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    if (bytes.byteLength > 100 * 1024) return null;
    const png =
      contentType === 'image/png' &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a;
    const jpeg =
      contentType === 'image/jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const webp =
      contentType === 'image/webp' &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50;
    if (!png && !jpeg && !webp) return null;
    return { contentType, dataBase64, bytes };
  } catch {
    return null;
  }
}

export function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

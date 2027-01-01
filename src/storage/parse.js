import { cleanAlerts, validHour } from '../core/alerts.js';
import { initialData } from '../core/state.js';
import { isValidDateKey } from '../subscriptions/dates.js';
import { normalizeWebUrl } from '../catalog/services.js';
import { checkedFields } from '../subscriptions/validation.js';

const SUB_KEYS = [
  'id',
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
  'iconData',
  'url',
  'catalogId',
  'catalogNameLocalized',
];
const CATALOG_KEYS = ['id', 'name', 'url', 'logo', 'iconData'];
const TRASH_KEYS = ['id', 'entry', 'deletedAt', 'index'];
const EXTRA_TOP_KEYS = ['rateMode', 'sortMode', 'pushRevision'];

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isValidSub = (s) =>
  isPlainObject(s) &&
  typeof s.name === 'string' &&
  isValidDateKey(s.next) &&
  Number.isFinite(Number(s.price)) &&
  (!s.alerts || Array.isArray(s.alerts)) &&
  (!s.endDate || isValidDateKey(s.endDate)) &&
  (!s.trialEnd || isValidDateKey(s.trialEnd));

function sanitizeUrl(value) {
  if (typeof value !== 'string') return '';
  const normalized = normalizeWebUrl(value);
  return normalized && normalized.length <= 2048 ? normalized : '';
}

function sanitizeIconData(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    return checkedFields({ url: '', iconData: value }).iconData;
  } catch {
    return '';
  }
}

function cleanSub(s) {
  const out = {};
  for (const key of SUB_KEYS) {
    if (!Object.hasOwn(s, key)) continue;
    const value = s[key];
    if (key === 'alerts') out.alerts = cleanAlerts(value);
    else if (key === 'name') out.name = value.slice(0, 240);
    else if (key === 'comment') out.comment = typeof value === 'string' ? value.slice(0, 4096) : '';
    else if (key === 'catalogId') out.catalogId = typeof value === 'string' ? value.slice(0, 200) : '';
    else if (key === 'icon') out.icon = typeof value === 'string' ? value.slice(0, 100) : '';
    else if (key === 'url') out.url = sanitizeUrl(value);
    else if (key === 'iconData') out.iconData = sanitizeIconData(value);
    else out[key] = value;
  }
  return out;
}

function cleanCatalog(items) {
  if (!Array.isArray(items)) return [];
  const result = [];
  for (const item of items) {
    if (!isPlainObject(item) || typeof item.name !== 'string' || !item.name.trim()) continue;
    const out = {};
    for (const key of CATALOG_KEYS) {
      if (!Object.hasOwn(item, key)) continue;
      const value = item[key];
      if (key === 'name') out.name = value.slice(0, 240);
      else if (key === 'logo') out.logo = typeof value === 'string' ? value.slice(0, 100) : '';
      else if (key === 'url') out.url = sanitizeUrl(value);
      else if (key === 'iconData') out.iconData = sanitizeIconData(value);
      else out[key] = value;
    }
    result.push(out);
  }
  return result;
}

function cleanTrash(items) {
  if (!Array.isArray(items)) return [];
  const result = [];
  for (const item of items) {
    if (!isPlainObject(item) || !isValidSub(item.entry)) continue;
    const out = {};
    for (const key of TRASH_KEYS) {
      if (!Object.hasOwn(item, key)) continue;
      out[key] = key === 'entry' ? cleanSub(item.entry) : item[key];
    }
    result.push(out);
  }
  return result;
}

function parseSaved(raw) {
  if (raw === null) return null;
  try {
    const data = JSON.parse(raw);
    if (
      !isPlainObject(data) ||
      !Array.isArray(data.subscriptions) ||
      !data.subscriptions.every(isValidSub)
    )
      return null;
    const base = initialData();
    const allowedTop = [...Object.keys(base), ...EXTRA_TOP_KEYS];
    for (const key of allowedTop) {
      if (!Object.hasOwn(data, key)) continue;
      if (key === 'subscriptions') base.subscriptions = data.subscriptions.map(cleanSub);
      else if (key === 'customCatalog') base.customCatalog = cleanCatalog(data.customCatalog);
      else if (key === 'trash') base.trash = cleanTrash(data.trash);
      else if (key === 'reminderHour') base.reminderHour = validHour(data[key]);
      else if (key === 'defaultAlerts') {
        if (Array.isArray(data[key])) base.defaultAlerts = cleanAlerts(data[key]);
      } else base[key] = data[key];
    }
    return base;
  } catch {
    return null;
  }
}

export { parseSaved };

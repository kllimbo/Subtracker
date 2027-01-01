import type { AccountData, Repository, Snapshot, SyncedPreferences } from '../core/types';
export type Session = { kind: 'local' } | { kind: 'account'; userId: string };
export type AccountRepository = (id: string) => Repository;

export const SYNCED_PREF_KEYS = [
  'currency',
  'showPeriod',
  'showComment',
  'showIcons',
  'defaultAlerts',
  'reminderHour',
] as const;

export const DEVICE_LOCAL_KEYS = [
  'theme',
  'language',
  'addPosition',
  'navTransparency',
  'notificationsEnabled',
  'privatePush',
  'pushRevision',
  'dismissedRemindersDate',
  'filter',
  'sortAsc',
  'formModelVersion',
  'rate',
  'eurRate',
  'rateDate',
  'rateManual',
  'rateMode',
  'rateSourceAt',
  'rateFetchedAt',
] as const;

export function selectRepository(
  session: Session,
  local: Repository,
  remote?: AccountRepository,
): Repository {
  if (session.kind === 'local') return local;
  if (!session.userId.trim() || !remote) throw Error('Account storage is not configured');
  return remote(session.userId);
}

export function resolveTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === 'string' && tz && tz.length <= 80) {
      new Intl.DateTimeFormat('en', { timeZone: tz });
      return tz;
    }
  } catch {
    /* Fall back to UTC if the runtime cannot report a valid IANA timezone. */
  }
  return 'UTC';
}

export function extractSyncedPreferences(s: Snapshot): SyncedPreferences {
  return structuredClone({
    currency: s.currency,
    showPeriod: s.showPeriod,
    showComment: s.showComment,
    showIcons: s.showIcons,
    defaultAlerts: Array.isArray(s.defaultAlerts) ? s.defaultAlerts : [2, 1, 0],
    reminderHour: typeof s.reminderHour === 'number' ? s.reminderHour : 9,
    timezone: resolveTimezone(),
  });
}

// Explicit allowlist matching v2.0.0 sync policy.
// Device-local settings (theme, language, layout, push keys/permissions, rates) never cross this boundary.
export function accountData(s: Snapshot): AccountData {
  const { subscriptions, customCatalog, trash, currency, showPeriod, showComment, showIcons } = s;
  const defaultAlerts = Array.isArray(s.defaultAlerts) ? s.defaultAlerts : [2, 1, 0];
  const reminderHour = typeof s.reminderHour === 'number' ? s.reminderHour : 9;
  return structuredClone({
    subscriptions,
    customCatalog,
    trash,
    currency,
    showPeriod,
    showComment,
    showIcons,
    defaultAlerts,
    reminderHour,
  });
}

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { run } from '../../netlify/functions/send-reminders.mjs';
import { cleanup } from '../../netlify/functions/cleanup-reminders.mjs';
import { scheduleStore, graceMs } from '../../config/push.js';

const now = Date.UTC(2026, 5, 1);
const day = 86400000;
const iso = (time) => new Date(time).toISOString();
function memory() {
  const rows = new Map();
  let revision = 0;
  function put(key, data) {
    const etag = String(++revision);
    rows.set(key, { data: structuredClone(data), etag });
    return { modified: true, etag };
  }
  return {
    rows,
    put,
    list: async ({ cursor }) => {
      const blobs = Array.from(rows.keys(), (key) => ({ key }));
      return cursor ? { blobs: blobs.slice(2) } : { blobs: blobs.slice(0, 2), cursor: 'second' };
    },
    getWithMetadata: async (key) => structuredClone(rows.get(key) ?? null),
    getMetadata: async (key) => ({ etag: rows.get(key)?.etag }),
    setJSON: vi.fn(async (key, data, options) => {
      if (options.onlyIfNew ? rows.has(key) : options.onlyIfMatch !== rows.get(key)?.etag)
        return { modified: false };
      return put(key, data);
    }),
    delete: async (key) => rows.delete(key),
  };
}
function fixture() {
  const schedules = memory(),
    sent = memory();
  const store = ({ name, consistency }) => {
    expect(consistency).toBe('strong');
    return name === scheduleStore ? schedules : sent;
  };
  return { store, schedules, sent };
}
const queue = (subscriptionId, count = 1) => ({
  subscriptionId,
  jobs: Array.from({ length: count }, (_, i) => ({ id: String(i), dueAt: iso(now) })),
});
beforeEach(() => {
  vi.stubEnv('ONESIGNAL_REST_API_KEY', 'local-test');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ errors: ['invalid subscription'] }, { status: 400 })),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('rotates across pages even with continuously backlogged devices', async () => {
  const { store, schedules } = fixture();
  for (let i = 0; i < 12; i++) schedules.put('device-' + i, queue(String(i), 60));
  const visited = new Set();
  for (let round = 0; round < 4; round++) {
    vi.setSystemTime(now + round * 300000);
    const deliver = vi.fn();
    await run(store, deliver);
    expect(deliver).toHaveBeenCalledTimes(45);
    const devices = deliver.mock.calls.map(([id]) => id);
    for (const id of devices) {
      visited.add(id);
      expect(devices.filter((value) => value === id)).toHaveLength(5);
    }
  }
  expect(visited.size).toBe(12);
});
it.each([true, false])(
  'merges racing receipts and preserves a newer schedule (existing %s)',
  async (existing) => {
    const { store, schedules, sent } = fixture();
    const key = 'device-a';
    schedules.put(key, queue('a'));
    if (existing) sent.put(key, { ids: { old: now } });
    await run(store, async () => {
      sent.put(key, { ids: { other: now } });
      schedules.put(key, queue('replacement', 2));
    });
    expect(sent.rows.get(key).data.ids).toEqual({ other: now, 0: now });
    expect(schedules.setJSON).toHaveBeenCalledOnce();
    expect(schedules.rows.get(key).data).toEqual(queue('replacement', 2));
  },
);
it('bounds provider failures across syncs and reuses the idempotency key', async () => {
  const { store, schedules, sent } = fixture();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const minute of [0, 5, 10, 15, 30, 65, 70, 90, 600]) {
    vi.setSystemTime(now + minute * 60000);
    schedules.put('device-a', queue('a'));
    await run(store);
  }
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(
    new Set(fetch.mock.calls.map(([, options]) => JSON.parse(options.body).idempotency_key)).size,
  ).toBe(1);
  expect(log.mock.calls.flat()).toEqual(Array(4).fill('Push delivery failed'));
  expect(sent.rows.get('device-a').data.ids).toEqual({});
  await cleanup(store, now + day);
  expect(sent.rows.get('device-a').data.retries).toEqual({});
});
it('only removes unchanged stale schedules with no recent or upcoming jobs', async () => {
  const { store, schedules } = fixture();
  const stale = iso(now - 91 * day);
  const cutoff = now - graceMs - 30 * day;
  for (const [key, updatedAt, times] of [
    ['empty', stale, []],
    ['expired', stale, [cutoff - 1]],
    ['active', stale, [cutoff - 1, now + day]],
    ['recent', stale, [cutoff]],
    ['fresh', iso(now - 90 * day), []],
    ['missing', undefined, []],
    ['invalid', stale, ['broken']],
    ['race', stale, []],
  ])
    schedules.put('device-' + key, {
      updatedAt,
      jobs: times.map((time) => ({ dueAt: typeof time === 'number' ? iso(time) : time })),
    });
  const read = schedules.getMetadata;
  schedules.getMetadata = async (key) => {
    if (key === 'device-race') schedules.put(key, queue('new'));
    return read(key);
  };
  await cleanup(store, now);
  expect([...schedules.rows.keys()]).toEqual([
    'device-active',
    'device-recent',
    'device-fresh',
    'device-missing',
    'device-invalid',
    'device-race',
  ]);
});

import { receiptsStore, scheduleStore, graceMs } from '../../config/push.js';
import { getStore } from '@netlify/blobs';

const day = 86400000;

async function* deviceKeys(store) {
  let cursor;
  const seen = new Set();
  do {
    const page = await store.list({ prefix: 'device-', cursor });
    for (const { key } of page.blobs) if (key.startsWith('device-')) yield key;
    cursor = page.cursor ?? page.next_cursor;
    if (cursor && seen.has(cursor)) throw new Error('Repeated cleanup cursor');
    seen.add(cursor);
  } while (cursor);
}

export async function cleanup(store = getStore, now = Date.now()) {
  const sentStore = store({ name: receiptsStore, consistency: 'strong' });
  for await (const key of deviceKeys(sentStore)) {
    const item = await sentStore.getWithMetadata(key, { type: 'json' });
    if (!item?.etag) continue;
    const entries = Object.entries(item.data.ids || {});
    const ids = Object.fromEntries(entries.filter(([, time]) => time > now - 30 * day));
    const pending = Object.entries(item.data.retries || {});
    const retries = Object.fromEntries(pending.filter(([, retry]) => retry.expires >= now));
    if (entries.length !== Object.keys(ids).length || pending.length !== Object.keys(retries).length)
      await sentStore.setJSON(key, { ...item.data, ids, retries }, { onlyIfMatch: item.etag });
  }

  const schedules = store({ name: scheduleStore, consistency: 'strong' });
  for await (const key of deviceKeys(schedules)) {
    const item = await schedules.getWithMetadata(key, { type: 'json' });
    if (!item?.etag || !item.data) continue;
    const { updatedAt, jobs } = item.data;
    if (typeof updatedAt !== 'string' || !(Date.parse(updatedAt) < now - 90 * day)) continue;
    if (
      !Array.isArray(jobs) ||
      !jobs.every(
        (job) => typeof job?.dueAt === 'string' && Date.parse(job.dueAt) < now - graceMs - 30 * day,
      )
    )
      continue;
    // Blobs delete has no conditional option. Recheck immediately before deletion.
    if ((await schedules.getMetadata(key))?.etag === item.etag) await schedules.delete(key);
  }
  return new Response(null, { status: 204 });
}

export default () => cleanup();
export const config = { schedule: '17 3 * * *' };

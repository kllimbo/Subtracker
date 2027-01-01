import { defaultAppId, scheduleStore, receiptsStore, graceMs } from '../../config/push.js';
import { getStore } from '@netlify/blobs';

import { createHash } from 'node:crypto';

const MAX_SENDS_PER_RUN = 45;
const MAX_SENDS_PER_DEVICE = 5;
const MAX_ATTEMPTS_PER_JOB = 4;
const INTERVAL_MS = 5 * 60 * 1000;

function deliveryKey(subscriptionId, jobId) {
  const bytes = createHash('sha256')
    .update(subscriptionId + ':' + jobId)
    .digest();
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

async function sendOne(subscriptionId, job, appId, apiKey) {
  const response = await fetch('https://api.onesignal.com/notifications', {
    method: 'POST',
    signal: AbortSignal.timeout(7000),
    headers: {
      Authorization: `Key ${apiKey}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      app_id: appId,
      idempotency_key: deliveryKey(subscriptionId, job.id),
      include_subscription_ids: [subscriptionId],
      headings: { en: job.titleEn || job.title, ru: job.title },
      contents: { en: job.bodyEn || job.body, ru: job.body },
      url: job.url,
    }),
  });
  const raw = await response.text();
  let result;
  try {
    result = JSON.parse(raw);
  } catch {
    result = null;
  }
  if (
    !response.ok ||
    typeof result?.id !== 'string' ||
    !result.id.trim() ||
    result.errors ||
    (Number.isFinite(result.recipients) && result.recipients < 1)
  ) {
    throw new Error('Unconfirmed push delivery');
  }
  return { id: result.id, recipients: result.recipients };
}

export async function run(store = getStore, deliver = sendOne) {
  const appId = process.env.ONESIGNAL_APP_ID || defaultAppId;
  const apiKey = process.env.ONESIGNAL_REST_API_KEY;
  if (!apiKey) {
    console.error('ONESIGNAL_REST_API_KEY is missing');
    return new Response('OneSignal server key is not configured', { status: 500 });
  }

  const schedules = store({ name: scheduleStore, consistency: 'strong' });
  const sentStore = store({ name: receiptsStore, consistency: 'strong' });
  const keys = new Set();
  let cursor;
  const seen = new Set();
  do {
    const page = await schedules.list({ prefix: 'device-', cursor });
    for (const { key } of page.blobs) keys.add(key);
    cursor = page.cursor ?? page.next_cursor;
    if (cursor && seen.has(cursor)) throw new Error('Repeated schedule cursor');
    seen.add(cursor);
  } while (cursor);

  const devices = [...keys].sort();
  const now = Date.now();
  const start = Math.floor(now / INTERVAL_MS) % (devices.length || 1);
  let conflicts = 0;
  let sentCount = 0;
  let attempts = 0;
  let failedCount = 0;

  for (const key of devices.slice(start).concat(devices.slice(0, start))) {
    if (attempts >= MAX_SENDS_PER_RUN) break;
    try {
      const snapshot = await schedules.getWithMetadata(key, { type: 'json' });
      const record = snapshot?.data;
      if (
        !snapshot?.etag ||
        !record?.subscriptionId ||
        !Array.isArray(record.jobs) ||
        !record.jobs.length
      )
        continue;
      let receipt = await sentStore.getWithMetadata(key, { type: 'json' });
      let used = 0;
      const removed = new Set();
      for (const job of record.jobs) {
        const due = Date.parse(job.dueAt);
        if (due > now) continue;
        if (
          !Number.isFinite(due) ||
          due < now - graceMs ||
          Object.hasOwn(receipt?.data.ids ?? {}, job.id)
        ) {
          removed.add(job);
          continue;
        }
        const token = deliveryKey(record.subscriptionId, job.id);
        const retry = receipt?.data.retries?.[token];
        if (retry?.count >= MAX_ATTEMPTS_PER_JOB || retry?.next > now) continue;
        if (used >= MAX_SENDS_PER_DEVICE || attempts >= MAX_SENDS_PER_RUN) break;
        const latest = await schedules.getMetadata(key);
        if (latest?.etag !== snapshot.etag) break;
        attempts++;
        used++;
        let success = false;
        try {
          await deliver(record.subscriptionId, job, appId, apiKey);
          success = true;
          sentCount++;
        } catch {
          failedCount++;
          console.error('Push delivery failed');
        }
        receipt = await saveReceipt(sentStore, key, receipt, job, token, now, success);
        if (success) removed.add(job);
      }
      if (removed.size) {
        const next = { ...record, jobs: record.jobs.filter((job) => !removed.has(job)) };
        if (!next.jobs.length && record.owner) delete next.subscriptionId;
        const result = await schedules.setJSON(key, next, { onlyIfMatch: snapshot.etag });
        // A newer sync owns the queue. Its next run will consult the receipts.
        if (result.modified === false) conflicts++;
      }
    } catch {
      console.error('Push storage operation failed');
    }
  }
  console.info(
    `[send-reminders] devices=${devices.length} attempts=${attempts} sent=${sentCount} failed=${failedCount} conflicts=${conflicts}`,
  );
  return new Response(`Sent ${sentCount} reminder(s)`);
}

async function saveReceipt(store, key, item, job, token, now, success) {
  for (let i = 0; i < 4; i++) {
    if (item && !item.etag) throw new Error('Missing receipt version');
    const data = { ...item?.data };
    const ids = { ...data.ids };
    const retries = { ...data.retries };
    if (Object.hasOwn(ids, job.id)) return item;
    if (success) {
      Object.defineProperty(ids, job.id, { value: now, enumerable: true });
      delete retries[token];
    } else {
      const count = (retries[token]?.count ?? 0) + 1;
      retries[token] = {
        count,
        next: now + INTERVAL_MS * 2 ** count,
        expires: Date.parse(job.dueAt) + graceMs,
      };
    }
    data.ids = ids;
    data.retries = retries;
    const result = await store.setJSON(
      key,
      data,
      item ? { onlyIfMatch: item.etag } : { onlyIfNew: true },
    );
    if (result.modified !== false && result.etag) return { data, etag: result.etag };
    item = await store.getWithMetadata(key, { type: 'json' });
    if (result.modified !== false && item) return item;
    if (!item) break;
  }
  throw new Error('Receipt conflict');
}

export default () => run();
export const config = { schedule: '*/5 * * * *' };

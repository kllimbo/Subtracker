import { test, expect } from 'vitest';
import { capture, changes } from '../../src/storage/changes.js';
import { parseSaved } from '../../src/storage/parse.js';
import { accountData, selectRepository } from '../../src/storage/session.ts';
const item = { id: 's', name: 'Example', price: 99, next: '2027-01-01', alerts: [1] };
const data = { subscriptions: [item], trash: [], customCatalog: [] };
test('Изменения, перенос в корзину и конфликты', () => {
  const next = structuredClone(data);
  expect(capture(data, next).subscriptions[0]).toBe(item);
  next.subscriptions[0].alerts.push(2);
  const copy = capture(data, next);
  expect(changes(data, copy)).toHaveLength(1);
  next.subscriptions[0].alerts.pop();
  expect(copy.subscriptions[0].alerts).toEqual([1, 2]);
  expect(changes(data, { ...data, subscriptions: [], trash: [{ id: 's', entry: item }] })).toHaveLength(
    2,
  );
  expect(() => changes(data, { ...data, subscriptions: [item, item] })).toThrow('record-conflict');
});
test('Повреждённое хранилище и даты', () => {
  for (const raw of [null, '{', '{}', '[]']) expect(parseSaved(raw)).toBeNull();
  for (const s of [
    null,
    { name: 1 },
    { alerts: '1' },
    { price: 'bad' },
    { trialEnd: 'x' },
    { endDate: 'x' },
    { next: 'x' },
  ])
    expect(parseSaved(JSON.stringify({ subscriptions: [s && { ...item, ...s }] }))).toBeNull();
  expect(parseSaved(JSON.stringify(data)).subscriptions).toEqual([item]);
});
test('Санитация legacy-полей в parseSaved', () => {
  const validPng =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const payload = `{"subscriptions":[{"id":"s1","name":"Test","price":10,"next":"2027-01-01","url":"javascript:alert(1)","iconData":"data:image/png;base64,AAAA","extra":"drop"},{"id":"s2","name":"Valid","price":20,"next":"2027-02-01","url":"example.com","iconData":"${validPng}"}],"customCatalog":[{"id":"c1","name":"MySvc","url":"javascript:void(0)","iconData":"data:image/png;base64,AAAA","extra":1}],"trash":[{"id":"t1","entry":{"id":"s3","name":"Old","price":5,"next":"2027-01-01","url":"javascript:x","__proto__":{"polluted":true}},"deletedAt":1,"index":0,"junk":2}],"unknownKey":"drop","__proto__":{"polluted":true}}`;
  const parsed = parseSaved(payload);
  expect(parsed).not.toHaveProperty('unknownKey');
  expect({}.polluted).toBeUndefined();
  expect(parsed.subscriptions[0]).toEqual({
    id: 's1',
    name: 'Test',
    price: 10,
    next: '2027-01-01',
    url: '',
    iconData: '',
  });
  expect(parsed.subscriptions[1].url).toBe('https://example.com/');
  expect(parsed.subscriptions[1].iconData).toBe(validPng);
  expect(parsed.customCatalog).toEqual([{ id: 'c1', name: 'MySvc', url: '', iconData: '' }]);
  expect(parsed.trash).toEqual([
    {
      id: 't1',
      entry: { id: 's3', name: 'Old', price: 5, next: '2027-01-01', url: '' },
      deletedAt: 1,
      index: 0,
    },
  ]);
});
test('Изоляция устройства', () => {
  expect(selectRepository({ kind: 'local' }, data)).toBe(data);
  expect(() => selectRepository({ kind: 'account', userId: '1' }, data)).toThrow();
  expect(selectRepository({ kind: 'account', userId: '1' }, data, (id) => id)).toBe('1');
  const copy = accountData({
    ...data,
    currency: 'EUR',
    showPeriod: true,
    showComment: false,
    showIcons: true,
    defaultAlerts: [2, 1, 0],
    reminderHour: 10,
    theme: 'dark',
    language: 'en',
    addPosition: 'left',
    navTransparency: 35,
    notificationsEnabled: false,
    privatePush: true,
    pushRevision: '1',
  });
  expect(copy).toMatchObject({
    currency: 'EUR',
    showPeriod: true,
    showComment: false,
    showIcons: true,
    defaultAlerts: [2, 1, 0],
    reminderHour: 10,
  });
  for (const key of [
    'theme',
    'language',
    'addPosition',
    'navTransparency',
    'notificationsEnabled',
    'privatePush',
    'pushRevision',
  ]) {
    expect(copy).not.toHaveProperty(key);
  }
  expect(copy.subscriptions[0]).not.toBe(item);
});

test('Настройки напоминаний входят в аккаунт, а устройство остаётся локальным', () => {
  const old = parseSaved(JSON.stringify(data));
  expect(old).toMatchObject({ reminderHour: 9, defaultAlerts: [2, 1, 0] });
  const copy = accountData(old);
  expect(copy).toMatchObject({
    reminderHour: 9,
    defaultAlerts: [2, 1, 0],
    currency: 'RUB',
    showPeriod: true,
    showComment: false,
    showIcons: true,
  });
  expect(copy).not.toHaveProperty('theme');
  expect(copy).not.toHaveProperty('language');
  expect(copy).not.toHaveProperty('addPosition');
  expect(copy).not.toHaveProperty('navTransparency');
  expect(copy).not.toHaveProperty('notificationsEnabled');
  expect(copy).not.toHaveProperty('privatePush');
});

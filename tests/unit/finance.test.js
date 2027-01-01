import { test, expect } from 'vitest';
import { monthlyCost, calculateBreakdown, remainingThisMonth } from '../../src/subscriptions/pricing.ts';
import { validInterval, needsInterval, checkedFields } from '../../src/subscriptions/validation.js';
const base = { price: 1200, period: 'month', currency: 'RUB', next: '2026-01-31' };
const calc = (s = {}, rates = {}, today = '2026-02-01') =>
  monthlyCost({ ...base, ...s }, today, { currency: 'RUB', rate: 90, eurRate: 100, ...rates });
test.each([
  ['month', 300, 300],
  ['year', 1200, 100],
  ['week', 100, 433.33333333],
  ['other', 100, 600],
  ['once', 1200, 100],
  ['month', 0, 0],
  ['month', 123456789.99, 123456789.99],
])('%s, сумма %s', (period, price, result) =>
  expect(calc({ price, period, interval: 5 })).toBeCloseTo(result, 6),
);
test.each([
  ['2025-12-31', 0],
  ['2026-01-01', 100],
  ['2026-12-31', 100],
  ['2027-01-01', 0],
])('Разовая оплата %s', (date, result) => expect(calc({ period: 'once' }, {}, date)).toBe(result));
test.each([
  ['USD', 'RUB', 900],
  ['EUR', 'RUB', 1000],
  ['USD', 'EUR', 9],
  ['EUR', 'USD', 100 / 9],
  ['RUB', 'EUR', 0.1],
  ['RUB', 'USD', 1 / 9],
  ['USD', 'USD', 10],
])('%s → %s', (from, currency, result) =>
  expect(calc({ price: 10, currency: from }, { currency })).toBeCloseTo(result, 9),
);
test('Нет курса или интервала', () => {
  for (const rate of [0, -1, null]) {
    expect(calc({ currency: 'USD' }, { rate })).toBeNull();
    expect(calc({}, { currency: 'EUR', eurRate: rate })).toBeNull();
  }
  expect(calc({ currency: 'XXX' })).toBeNull();
  expect(calc({ period: 'other' })).toBeNull();
  expect(calc({ price: 0, currency: 'USD' }, { rate: null })).toBe(0);
});
test('Смена курса и валюты сохраняет исходные копейки', () => {
  const s = { currency: 'USD', price: 10.01 };
  for (let i = 0; i < 100; i++) {
    expect(calc(s, { rate: 95 })).toBeCloseTo(950.95);
    expect(calc(s, { currency: 'EUR' }).toFixed(2)).toBe('9.01');
  }
  expect(s.price).toBe(10.01);
  expect([calc(s), calc({ currency: 'EUR', price: 1 }), calc()].reduce((a, b) => a + b)).toBeCloseTo(
    2200.9,
  );
});
test.each([1, 36600, '12', 0, 36601, -1, 1.1, NaN, null, true, ''])('Интервал %s', (v) => {
  const ok = [1, 36600, '12'].includes(v);
  expect(validInterval(v)).toBe(ok);
  expect(needsInterval({ period: 'other', interval: v })).toBe(!ok);
});
test('Границы импорта полей', () => {
  for (const [key, max] of Object.entries({
    name: 240,
    comment: 4096,
    url: 2048,
    catalogId: 200,
    icon: 100,
    logo: 100,
  })) {
    expect(() => checkedFields({ [key]: 'a'.repeat(max + 1) })).toThrow();
    expect(() => checkedFields({ [key]: 3 })).toThrow();
  }
  expect(() => checkedFields({ url: 'file:///local' })).toThrow();
  for (const iconData of ['x', 'a'.repeat(140001), 'data:image/png;base64,YQ==', 42])
    expect(() => checkedFields({ iconData })).toThrow();
  for (const [format, prefix] of [
    ['png', '\x89PNG\r\n\x1a\n'],
    ['jpeg', '\xff\xd8\xff'],
    ['webp', 'RIFF1234WEBP'],
  ]) {
    const iconData = 'data:image/' + format + ';base64,' + btoa(prefix);
    expect(checkedFields({ iconData }).iconData).toBe(iconData);
  }
});
test('Детализация суммы по валютам, статусам и ошибкам', () => {
  const rates = { currency: 'RUB', rate: 90, eurRate: 100 };
  const items = [
    { ...base, id: '1', price: 1000, currency: 'RUB', status: 'active' },
    { ...base, id: '2', price: 10, currency: 'USD', status: 'active' },
    { ...base, id: '3', price: 1200, period: 'year', currency: 'EUR', status: 'active' },
    { ...base, id: '4', price: 500, currency: 'RUB', status: 'trial' },
    { ...base, id: '5', price: 300, currency: 'RUB', status: 'cancelled' },
    { ...base, id: '6', price: 300, currency: 'RUB', status: 'done' },
    { ...base, id: '7', price: 300, currency: 'RUB', status: 'active', archived: true },
  ];
  const info = calculateBreakdown(items, '2026-02-01', rates);
  expect(info.monthly).toBeCloseTo(11900, 6);
  expect(info.yearly).toBeCloseTo(11900 * 12, 6);
  expect(info.daily).toBeCloseTo((11900 * 12) / 365, 6);
  expect(info.includedCount).toBe(4);
  expect(info.trialCount).toBe(1);
  expect(info.excludedCount).toBe(3);
  expect(info.incompleteInterval).toBe(false);
  expect(info.missingRate).toBe(false);
  expect(info.byCurrency).toEqual({ RUB: 1000, USD: 10, EUR: 100 });

  const noRate = calculateBreakdown(items, '2026-02-01', { currency: 'RUB', rate: null, eurRate: 100 });
  expect(noRate.monthly).toBeNull();
  expect(noRate.yearly).toBeNull();
  expect(noRate.daily).toBeNull();
  expect(noRate.missingRate).toBe(true);
  expect(noRate.incompleteInterval).toBe(false);

  const badInterval = calculateBreakdown(
    [{ ...base, id: 'bad', period: 'other', interval: 0, status: 'active' }],
    '2026-02-01',
    rates,
  );
  expect(badInterval.monthly).toBeNull();
  expect(badInterval.incompleteInterval).toBe(true);
  expect(badInterval.missingRate).toBe(false);
});

const forecast = (items, today = '2027-01-17', rates = {}) =>
  remainingThisMonth(
    items.map((item) => ({
      ...base,
      status: 'active',
      auto: true,
      next: '2027-01-17',
      price: 10,
      ...item,
    })),
    today,
    { currency: 'RUB', rate: null, eurRate: null, ...rates },
  );

test('Разовые и ручные платежи включают сегодня и 31 число', () => {
  expect(
    forecast([
      { period: 'once', next: '2027-01-31' },
      { period: 'once', next: '2027-02-01' },
      { period: 'week', auto: false },
      { auto: false, next: '2026-12-17' },
    ]),
  ).toBe(20);
  expect(forecast([{ period: 'once', next: '2027-01-31' }], '2027-01-31')).toBe(10);
});
test('Повторные списания и конвертация до конца месяца', () => {
  expect(
    forecast([{ period: 'week', next: '2027-01-03', currency: 'USD' }], undefined, { rate: 90 }),
  ).toBe(2700);
  expect(forecast([{ period: 'other', interval: 2 }])).toBe(80);
  expect(forecast([{ next: '2027-01-31', billingDay: 31 }], '2027-02-28')).toBe(10);
  expect(
    forecast([{ period: 'year', next: '2026-01-31' }], undefined, { currency: 'EUR', eurRate: 100 }),
  ).toBeCloseTo(0.1);
});
test('Исключённые подписки и отсутствующие курсы', () => {
  expect(
    forecast([
      { status: 'trial' },
      { status: 'cancelled' },
      { status: 'done' },
      { archived: true },
      { period: 'other', interval: 0 },
      { currency: 'USD', next: '2027-02-01' },
    ]),
  ).toBe(0);
  expect(forecast([{}, { currency: 'USD' }])).toBeNull();
});

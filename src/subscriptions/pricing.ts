import { subscriptionDate, isValidDateKey, catchUpDate, advanceDate } from './dates.js';
import { validInterval } from './interval';
import type { Rates, Currency, Subscription } from '../core/types';
function rubPerUnit(currency: Currency, rates: Rates) {
  if (currency === 'RUB') return 1;
  if (currency === 'USD') return rates.rate && rates.rate > 0 ? rates.rate : null;
  if (currency === 'EUR') return rates.eurRate && rates.eurRate > 0 ? rates.eurRate : null;
  return null;
}

export function monthlyCost(s: Subscription, today: string, rates: Rates): number | null {
  if (s.period === 'other' && !validInterval(s.interval)) return null;
  let n = Number(s.price) || 0;
  if (n === 0) return 0;
  if (s.period === 'year') n /= 12;
  else if (s.period === 'week') n *= 52 / 12;
  else if (s.period === 'once') {
    const months =
      12 * (Number(today.slice(0, 4)) - Number(s.next.slice(0, 4))) +
      Number(today.slice(5, 7)) -
      Number(s.next.slice(5, 7));
    if (months < 0 || months >= 12) return 0;
    n /= 12;
  } else if (s.period === 'other') n *= 30 / (Number(s.interval) || 30);
  return convert(n, s.currency, rates);
}

function convert(n: number, currency: Currency, rates: Rates) {
  if (n === 0) return 0;
  if (currency !== rates.currency) {
    const fromRate = rubPerUnit(currency, rates);
    const toRate = rubPerUnit(rates.currency, rates);
    if (!fromRate || !toRate) return null;
    n = (n * fromRate) / toRate;
  }
  return n;
}

export function remainingThisMonth(
  subscriptions: Subscription[],
  today: string,
  rates: Rates,
): number | null {
  const month = today.slice(0, 7);
  let total = 0;
  for (const s of subscriptions) {
    if (s.archived || s.status !== 'active' || (s.period === 'other' && !validInterval(s.interval)))
      continue;
    let date = subscriptionDate(s);
    if (!isValidDateKey(date)) continue;
    const repeats = s.auto === true && s.period !== 'once';
    if (repeats && date < today) date = catchUpDate(date, s, today);
    if (date < today || !date.startsWith(month)) continue;
    const price = convert(Number(s.price), s.currency, rates);
    if (price === null) return null;
    while (date.startsWith(month)) {
      total += price;
      if (!repeats) break;
      const next = advanceDate(date, s);
      if (next <= date) break;
      date = next;
    }
  }
  return total;
}

export interface TotalBreakdown {
  monthly: number | null;
  yearly: number | null;
  daily: number | null;
  includedCount: number;
  trialCount: number;
  excludedCount: number;
  incompleteInterval: boolean;
  missingRate: boolean;
  byCurrency: Record<Currency, number>;
}

export function calculateBreakdown(
  subscriptions: Subscription[],
  today: string,
  rates: Rates,
): TotalBreakdown {
  const byCurrency: Record<Currency, number> = { RUB: 0, USD: 0, EUR: 0 };
  let includedCount = 0;
  let trialCount = 0;
  let excludedCount = 0;
  let incompleteInterval = false;
  let incomplete = false;
  let sum = 0;
  for (const s of subscriptions) {
    if (s.archived || s.status === 'done' || s.status === 'cancelled') {
      excludedCount++;
      continue;
    }
    includedCount++;
    if (s.status === 'trial') {
      trialCount++;
      continue;
    }
    const invalidInterval = s.period === 'other' && !validInterval(s.interval);
    if (invalidInterval) {
      incompleteInterval = true;
      incomplete = true;
      continue;
    }
    const native = monthlyCost(s, today, { ...rates, currency: s.currency });
    if (native !== null && Object.hasOwn(byCurrency, s.currency)) byCurrency[s.currency] += native;
    const value = monthlyCost(s, today, rates);
    if (value === null) incomplete = true;
    else sum += value;
  }
  const monthly = incomplete ? null : sum;
  return {
    monthly,
    yearly: monthly === null ? null : monthly * 12,
    daily: monthly === null ? null : (monthly * 12) / 365,
    includedCount,
    trialCount,
    excludedCount,
    incompleteInterval,
    missingRate: incomplete && !incompleteInterval,
    byCurrency,
  };
}

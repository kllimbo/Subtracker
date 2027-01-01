import { model } from '../core/state.js';
import { iso } from './dates.js';
import { monthlyCost, calculateBreakdown, remainingThisMonth } from './pricing.ts';
export function monthlyEquivalent(s, today = iso()) {
  return monthlyCost(s, today, { currency: model.preferences.currency, ...model.rates });
}
export function totalBreakdown(today = iso()) {
  const rates = { currency: model.preferences.currency, ...model.rates };
  const { subscriptions } = model.user;
  return {
    ...calculateBreakdown(subscriptions, today, rates),
    remainingThisMonth: remainingThisMonth(subscriptions, today, rates),
  };
}

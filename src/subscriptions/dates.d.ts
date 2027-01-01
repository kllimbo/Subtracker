import type { Subscription } from '../core/types';
export function subscriptionDate(s: Subscription): string;
export function isValidDateKey(date: string): boolean;
export function catchUpDate(date: string, s: Subscription, today: string): string;
export function advanceDate(date: string, s: Subscription): string;

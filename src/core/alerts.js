export const alertDays = [7, 3, 2, 1, 0];
export const standardAlerts = [2, 1, 0];
export const reminderHours = Array.from({ length: 16 }, (_, i) => 7 + i);
export const validHour = (hour) => (reminderHours.includes(hour) ? hour : 9);
export const hourLabel = (hour) => String(hour).padStart(2, '0') + ':00';
export const cleanAlerts = (values) =>
  Array.isArray(values) ? [...new Set(values.filter((day) => alertDays.includes(day)))] : [];

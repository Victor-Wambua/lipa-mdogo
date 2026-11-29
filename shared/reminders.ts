/** Reminder wording. Reminders are drafts shown as "would be sent": nothing in this app sends a message. */
export const REMINDER_KINDS = ['due_soon', 'overdue'] as const;
export type ReminderKind = (typeof REMINDER_KINDS)[number];

export const DEFAULT_REMINDER: Record<ReminderKind, string> = {
  due_soon:
    'Hello {name}, a reminder that KES {amount} for {item} ({plan}) is due on {due}. You can pay by M-Pesa prompt from your plan page. Thank you.',
  overdue:
    'Hello {name}, KES {amount} for {item} ({plan}) was due on {due} and is {days} days late. Please pay when you can, or ask the shop to move the date. Thank you.',
};

export const PLACEHOLDERS = ['name', 'amount', 'item', 'plan', 'due', 'days'] as const;
export const MAX_REMINDER_LENGTH = 320;

export interface ReminderVars {
  name: string;
  amount: string;
  item: string;
  plan: string;
  due: string;
  days: string;
}

/** Fill the placeholders. An unknown placeholder is left as typed so the owner sees the mistake in the preview. */
export function renderReminder(template: string, vars: ReminderVars): string {
  return template.replace(/\{([a-z]+)\}/g, (whole, key: string) =>
    (PLACEHOLDERS as readonly string[]).includes(key) ? vars[key as keyof ReminderVars] : whole,
  );
}

export function validateReminder(template: unknown): string | null {
  if (typeof template !== 'string' || template.trim().length < 10)
    return 'Write at least 10 characters.';
  if (template.length > MAX_REMINDER_LENGTH)
    return `Keep it under ${MAX_REMINDER_LENGTH} characters so it fits in two text messages.`;
  return null;
}

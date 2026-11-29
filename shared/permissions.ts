export const ROLES = ['owner', 'attendant', 'viewer', 'customer'] as const;
export type Role = (typeof ROLES)[number];

/**
 * What each role may do. The server checks these on every request (`perm` in server/app.ts); the web
 * app only reads the same table to decide what to show. A customer is additionally limited to their own
 * plans: see `server/domain/scope.ts`.
 */
export const PERMISSIONS = {
  'dashboard.view': ['owner', 'viewer'],
  'plan.view': ['owner', 'attendant', 'viewer'],
  'plan.create': ['owner', 'attendant'],
  'customer.manage': ['owner', 'attendant'],
  'setup.manage': ['owner'],
  'request.create': ['owner', 'attendant', 'customer'],
  'request.decide': ['owner'],
  'fee.waive': ['owner'],
  'plan.default': ['owner'],
  'plan.cancel': ['owner'],
  'pay.start': ['owner', 'attendant', 'customer'],
  'exception.resolve': ['owner'],
  'exception.view': ['owner', 'viewer'],
  'reminder.view': ['owner', 'attendant', 'viewer'],
  'reminder.edit': ['owner'],
  'audit.view': ['owner', 'viewer'],
  'clock.set': ['owner'],
  'day.run': ['owner'],
  'users.manage': ['owner'],
  'customer.self': ['customer'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export const can = (role: Role, permission: Permission): boolean =>
  (PERMISSIONS[permission] as readonly Role[]).includes(role);

export const ROLE_LABEL: Record<Role, string> = {
  owner: 'Owner',
  attendant: 'Attendant',
  viewer: 'Viewer',
  customer: 'Customer',
};

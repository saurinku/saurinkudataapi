import { UserRole } from '@vtu/types';

/** Highest rank wins when a user holds more than one role. */
export const ROLE_RANK: Record<UserRole, number> = {
  [UserRole.CUSTOMER]: 1,
  [UserRole.SUPPORT]: 2,
  [UserRole.FINANCE]: 3,
  [UserRole.ADMIN]: 4,
  [UserRole.SUPER_ADMIN]: 5,
};

/**
 * Clean a submitted role list: keep known roles, drop duplicates, put the
 * strongest first, and never keep CUSTOMER next to a staff role (everyone can
 * buy airtime, so CUSTOMER means "only a customer").
 */
export function normalizeRoles(input: unknown): UserRole[] {
  const values = Array.isArray(input) ? input : [input];
  const known = Object.values(UserRole);
  const roles = values.filter(
    (value): value is UserRole => typeof value === 'string' && known.includes(value as UserRole),
  );
  const unique = [...new Set(roles)].sort((a, b) => ROLE_RANK[b] - ROLE_RANK[a]);
  const staff = unique.filter((role) => role !== UserRole.CUSTOMER);
  return staff.length ? staff : [UserRole.CUSTOMER];
}

/** The role stored in `users.role`: the strongest one the user holds. */
export function primaryRole(roles: UserRole[]): UserRole {
  return normalizeRoles(roles)[0] ?? UserRole.CUSTOMER;
}

/** Every role a user holds; older rows only have the single `role`. */
export function rolesOf(user: { role: UserRole; roles?: UserRole[] | null }): UserRole[] {
  return user.roles?.length ? user.roles : [user.role];
}

export function hasRole(
  user: { role: UserRole; roles?: UserRole[] | null },
  role: UserRole,
): boolean {
  return rolesOf(user).includes(role);
}

export function hasAnyRole(
  user: { role: UserRole; roles?: UserRole[] | null },
  roles: UserRole[],
): boolean {
  return rolesOf(user).some((role) => roles.includes(role));
}

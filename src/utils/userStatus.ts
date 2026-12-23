/**
 * Shared SQL helpers for deriving effective user status.
 *
 * Explicit `'blacklisted'` status is always preserved as an administrative override,
 * non-student accounts retain their stored `users.status`, and student accounts
 * dynamically resolve to `'active'` when they have a completed seat allocation for
 * today's IST date (`todayIST()`), or `'inactive'` otherwise.
 */

export type UserStatus = "active" | "inactive" | "blacklisted";

export function buildHasTodayAllocationSql(userAlias = "u"): string {
  return `EXISTS (
  SELECT 1
  FROM seat_allocations sa
  INNER JOIN subscriptions s ON s.id = sa.subscription_id
  WHERE s.user_id = ${userAlias}.id
    AND s.payment_status = 'completed'
    AND sa.allocation_date = ?
)`;
}

export function buildEffectiveUserStatusSql(userAlias = "u"): string {
  const hasTodayAllocation = buildHasTodayAllocationSql(userAlias);
  return `CASE
  WHEN ${userAlias}.status = 'blacklisted' THEN 'blacklisted'
  WHEN ${userAlias}.role <> 'student' THEN ${userAlias}.status
  WHEN ${hasTodayAllocation} THEN 'active'
  ELSE 'inactive'
END`;
}

export function buildEffectiveStatusFilter(
  status: UserStatus,
  todayIst: string,
  userAlias = "u",
): { sql: string; params: string[] } {
  if (status === "blacklisted") {
    return {
      sql: `${userAlias}.status = 'blacklisted'`,
      params: [],
    };
  }

  const hasTodayAllocation = buildHasTodayAllocationSql(userAlias);
  if (status === "active") {
    return {
      sql: `(${userAlias}.status <> 'blacklisted' AND ((${userAlias}.role = 'student' AND ${hasTodayAllocation}) OR (${userAlias}.role <> 'student' AND ${userAlias}.status = 'active')))`,
      params: [todayIst],
    };
  }

  return {
    sql: `(${userAlias}.status <> 'blacklisted' AND ((${userAlias}.role = 'student' AND NOT ${hasTodayAllocation}) OR (${userAlias}.role <> 'student' AND ${userAlias}.status = 'inactive')))`,
    params: [todayIst],
  };
}

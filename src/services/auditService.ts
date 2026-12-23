import type { Pool, PoolConnection, ResultSetHeader } from "mysql2/promise";

export interface AuditLogInput {
  actorId: number;
  action: string;
  targetType: string;
  targetId: number | string;
  metadata?: Record<string, unknown>;
}

/**
 * PR3: Records an immutable staff/admin action in audit_logs.
 * Can run inside an active transaction (PoolConnection) or on the shared Pool.
 */
export async function recordAuditLog(
  db: Pick<Pool | PoolConnection, "query">,
  input: AuditLogInput,
): Promise<number> {
  const [res] = await db.query<ResultSetHeader>(
    `INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
     VALUES (?, ?, ?, ?, ?)`,
    [
      input.actorId,
      input.action,
      input.targetType,
      String(input.targetId),
      input.metadata ? JSON.stringify(input.metadata) : null,
    ],
  );
  return res.insertId;
}

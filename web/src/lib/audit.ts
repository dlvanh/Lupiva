import { eq } from "drizzle-orm";
import { getDb, type DatabaseClient } from "@/db";
import { auditLogs, crfSubmissions, patientProfiles } from "@/db/schema";
import { decryptField } from "@/lib/crypto";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AuditAction =
  | "auth.login_success"
  | "auth.login_failed"
  | "auth.login_rate_limited"
  | "auth.role_mismatch"
  | "auth.logout"
  | "auth.register_success"
  | "auth.register_denied"
  | "auth.register_rate_limited"
  | "auth.otp_sent"
  | "auth.otp_rate_limited"
  | "submission.created"
  | "submission.updated"
  | "submission.image_stored"
  | "submission.sent_to_pipeline"
  | "submission.pipeline_retried"
  | "submission.opened"
  | "admin.account_created"
  | "admin.account_updated"
  | "admin.sessions_revoked"
  | "admin.pipeline_retried"
  | "admin.pipeline_marked_failed"
  | "admin.pipeline_reset"
  | "admin.pipeline_synced"
  | "ai_performance.pipeline_run_recorded"
  | "ai_performance.crf_approved"
  | "ai_performance.field_edited"
  | "ai_performance.metrics_synced";

export interface WriteAuditLogInput {
  actorUserId?: string | null;
  actorRole?: string | null;
  action: AuditAction;
  targetType:
    | "user"
    | "session"
    | "auth_gate"
    | "crf_submission"
    | "uploaded_document"
    | "pipeline_queue"
    | "ai_pipeline_run"
    | "system";
  targetId?: string | null;
  patientProfileId?: string | null;
  studyId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  /** Must NEVER include plaintext PII (email, fullName, password, studyId-as-name, HIV result) */
  metadata?: Record<string, unknown>;
}

export async function writeAuditLog(
  entry: WriteAuditLogInput,
  db: DatabaseClient = getDb()
): Promise<void> {
  let patientProfileId = entry.patientProfileId ?? null;
  let studyId = entry.studyId ?? null;

  if (
    entry.patientProfileId === undefined &&
    entry.targetType === "crf_submission" &&
    entry.targetId &&
    UUID_RE.test(entry.targetId)
  ) {
    try {
      const [row] = await db
        .select({
          profileId: patientProfiles.id,
          studyIdEncrypted: patientProfiles.studyIdEncrypted,
        })
        .from(crfSubmissions)
        .innerJoin(
          patientProfiles,
          eq(crfSubmissions.patientProfileId, patientProfiles.id)
        )
        .where(eq(crfSubmissions.id, entry.targetId))
        .limit(1);
      if (row) {
        patientProfileId = row.profileId;
        try {
          studyId =
            studyId ??
            decryptField(
              row.studyIdEncrypted,
              `patient_profiles:${row.profileId}:study_id`
            );
        } catch {
          // Ignore if crypto key isn't configured in a minimal test.
        }
      }
    } catch {
      // Best-effort linkage only; never fail audit logging.
    }
  }

  await db.insert(auditLogs).values({
    actorUserId: entry.actorUserId ?? null,
    actorRole: entry.actorRole ?? null,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId ?? null,
    patientProfileId,
    studyId,
    ipAddress: entry.ipAddress ?? null,
    userAgent: entry.userAgent ?? null,
    metadataJson: entry.metadata ?? {},
  });
}

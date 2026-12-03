import { desc, eq, isNull, and } from "drizzle-orm";
import type { SleCrfPatientRecord } from "@/data/crfData";
import { getDb, type DatabaseClient } from "@/db";
import {
  aiFieldEdits,
  aiPipelineRuns,
  crfSubmissions,
  patientProfiles,
  type AiFieldEditKind,
  type AiFieldEditSource,
  type AiPipelineRunStatus,
} from "@/db/schema";
import { writeAuditLog } from "@/lib/audit";
import type { CrfViewWithSources } from "@/lib/crfEvidence";
import { decryptField } from "@/lib/crypto";

export interface PythonIntakeMetric {
  job_id: string;
  case_id: string | null;
  registry_code: string | null;
  status: string;
  engine: string | null;
  model: string | null;
  expected_files: number;
  uploaded_files: number;
  created_at_utc?: string | null;
  started_at_utc?: string | null;
  completed_at_utc?: string | null;
  ocr_duration_ms: number | null;
  deid_duration_ms: number | null;
  ai_extraction_duration_ms: number | null;
  total_duration_ms: number | null;
  deid_blocked_count?: number;
  no_content_count?: number;
  ocr_agreement?: {
    match?: number;
    mismatch?: number;
    unchecked?: number;
    disagreements?: number;
  } | null;
  observations?: number;
}

export interface PythonCaseMetric {
  case_id: string;
  registry_code: string | null;
  study_id: string | null;
  latest_engine: string | null;
  latest_model: string | null;
  timings: {
    ocr_duration_ms: number | null;
    deid_duration_ms: number | null;
    ai_extraction_duration_ms: number | null;
    total_duration_ms: number | null;
  };
  observation_metrics: {
    total: number;
    pending: number;
    accepted_unchanged: number;
    corrected: number;
    rejected: number;
    accuracy_rate: number | null;
    field_edit_hotspots?: Record<string, number>;
  };
  crf_metrics: {
    reviewed: boolean;
    model: string | null;
    suggestions_duration_ms: number | null;
    origin_counts: Record<string, number>;
    edit_count: number;
    ai_proposed_slots: number;
    ai_accepted_slots: number;
    ai_overridden_slots: number;
    edited_slot_codes?: string[];
  };
  edit_count_total: number;
}

export interface PythonAiPerformanceResponse {
  schema_version: string;
  generated_at_utc: string;
  case_id: string | null;
  summary: Record<string, unknown>;
  intakes: PythonIntakeMetric[];
  cases: PythonCaseMetric[];
  audit_events: Array<{
    sequence: number;
    kind: string;
    created_at_utc: string;
    case_id: string | null;
    job_id: string | null;
    actor_role: string | null;
    duration_ms: number | null;
    summary: Record<string, unknown>;
  }>;
}

export interface UpsertPipelineRunInput {
  submissionId?: string | null;
  patientProfileId?: string | null;
  studyId?: string | null;
  pipelineIntakeId?: string | null;
  pipelineCaseId?: string | null;
  engine?: string;
  modelName?: string | null;
  status: AiPipelineRunStatus;
  documentCount?: number;
  ocrDurationMs?: number | null;
  deidDurationMs?: number | null;
  aiExtractionDurationMs?: number | null;
  totalDurationMs?: number | null;
  deidBlockedCount?: number;
  deidHeldCount?: number;
  extractedFieldCount?: number;
  autoReviewEligibleCount?: number;
  ocrAgreementCount?: number;
  ocrDisagreementCount?: number;
  reviewedFieldCount?: number;
  unchangedFieldCount?: number;
  editedFieldCount?: number;
  manualEntryCount?: number;
  startedAt?: Date | null;
  completedAt?: Date | null;
}

export function computeAccuracyRate(
  unchangedCount: number,
  reviewedCount: number
): number | null {
  if (reviewedCount <= 0) return null;
  return Number((Math.max(0, unchangedCount) / reviewedCount).toFixed(4));
}

export function safeDecryptStudyId(
  studyIdEncrypted: string,
  profileId: string
): string | null {
  try {
    return decryptField(
      studyIdEncrypted,
      `patient_profiles:${profileId}:study_id`
    );
  } catch {
    return null;
  }
}

export async function upsertAiPipelineRun(
  input: UpsertPipelineRunInput,
  db: DatabaseClient = getDb()
): Promise<string> {
  const now = new Date();
  let existingId: string | null = null;
  let existingRow: typeof aiPipelineRuns.$inferSelect | undefined;

  if (input.pipelineIntakeId) {
    const [byIntake] = await db
      .select()
      .from(aiPipelineRuns)
      .where(eq(aiPipelineRuns.pipelineIntakeId, input.pipelineIntakeId))
      .limit(1);
    if (byIntake) {
      existingRow = byIntake;
      existingId = byIntake.id;
    } else if (input.submissionId) {
      const [bySubNoIntake] = await db
        .select()
        .from(aiPipelineRuns)
        .where(
          and(
            eq(aiPipelineRuns.submissionId, input.submissionId),
            isNull(aiPipelineRuns.pipelineIntakeId)
          )
        )
        .orderBy(desc(aiPipelineRuns.createdAt))
        .limit(1);
      if (bySubNoIntake) {
        existingRow = bySubNoIntake;
        existingId = bySubNoIntake.id;
      }
    }
  } else if (input.submissionId) {
    const [bySub] = await db
      .select()
      .from(aiPipelineRuns)
      .where(eq(aiPipelineRuns.submissionId, input.submissionId))
      .orderBy(desc(aiPipelineRuns.createdAt))
      .limit(1);
    if (bySub) {
      existingRow = bySub;
      existingId = bySub.id;
    }
  }

  const reviewed =
    input.reviewedFieldCount ?? existingRow?.reviewedFieldCount ?? 0;
  const unchanged =
    input.unchangedFieldCount ?? existingRow?.unchangedFieldCount ?? 0;
  const accuracyRate = computeAccuracyRate(unchanged, reviewed);

  if (existingId && existingRow) {
    await db
      .update(aiPipelineRuns)
      .set({
        submissionId: input.submissionId ?? existingRow.submissionId,
        patientProfileId:
          input.patientProfileId ?? existingRow.patientProfileId,
        studyId: input.studyId ?? existingRow.studyId,
        pipelineIntakeId:
          input.pipelineIntakeId ?? existingRow.pipelineIntakeId,
        pipelineCaseId: input.pipelineCaseId ?? existingRow.pipelineCaseId,
        engine: input.engine ?? existingRow.engine,
        modelName:
          input.modelName !== undefined
            ? input.modelName
            : existingRow.modelName,
        status: input.status,
        documentCount: input.documentCount ?? existingRow.documentCount,
        ocrDurationMs:
          input.ocrDurationMs !== undefined
            ? input.ocrDurationMs
            : existingRow.ocrDurationMs,
        deidDurationMs:
          input.deidDurationMs !== undefined
            ? input.deidDurationMs
            : existingRow.deidDurationMs,
        aiExtractionDurationMs:
          input.aiExtractionDurationMs !== undefined
            ? input.aiExtractionDurationMs
            : existingRow.aiExtractionDurationMs,
        totalDurationMs:
          input.totalDurationMs !== undefined
            ? input.totalDurationMs
            : existingRow.totalDurationMs,
        deidBlockedCount:
          input.deidBlockedCount ?? existingRow.deidBlockedCount,
        deidHeldCount: input.deidHeldCount ?? existingRow.deidHeldCount,
        extractedFieldCount:
          input.extractedFieldCount ?? existingRow.extractedFieldCount,
        autoReviewEligibleCount:
          input.autoReviewEligibleCount ?? existingRow.autoReviewEligibleCount,
        ocrAgreementCount:
          input.ocrAgreementCount ?? existingRow.ocrAgreementCount,
        ocrDisagreementCount:
          input.ocrDisagreementCount ?? existingRow.ocrDisagreementCount,
        reviewedFieldCount: reviewed,
        unchangedFieldCount: unchanged,
        editedFieldCount:
          input.editedFieldCount ?? existingRow.editedFieldCount,
        manualEntryCount:
          input.manualEntryCount ?? existingRow.manualEntryCount,
        accuracyRate,
        startedAt:
          input.startedAt !== undefined
            ? input.startedAt
            : existingRow.startedAt,
        completedAt:
          input.completedAt !== undefined
            ? input.completedAt
            : existingRow.completedAt,
        updatedAt: now,
      })
      .where(eq(aiPipelineRuns.id, existingId));
    return existingId;
  }

  const [inserted] = await db
    .insert(aiPipelineRuns)
    .values({
      submissionId: input.submissionId ?? null,
      patientProfileId: input.patientProfileId ?? null,
      studyId: input.studyId ?? null,
      pipelineIntakeId: input.pipelineIntakeId ?? null,
      pipelineCaseId: input.pipelineCaseId ?? null,
      engine: input.engine ?? "gemini",
      modelName: input.modelName ?? null,
      status: input.status,
      documentCount: input.documentCount ?? 0,
      ocrDurationMs: input.ocrDurationMs ?? null,
      deidDurationMs: input.deidDurationMs ?? null,
      aiExtractionDurationMs: input.aiExtractionDurationMs ?? null,
      totalDurationMs: input.totalDurationMs ?? null,
      deidBlockedCount: input.deidBlockedCount ?? 0,
      deidHeldCount: input.deidHeldCount ?? 0,
      extractedFieldCount: input.extractedFieldCount ?? 0,
      autoReviewEligibleCount: input.autoReviewEligibleCount ?? 0,
      ocrAgreementCount: input.ocrAgreementCount ?? 0,
      ocrDisagreementCount: input.ocrDisagreementCount ?? 0,
      reviewedFieldCount: reviewed,
      unchangedFieldCount: unchanged,
      editedFieldCount: input.editedFieldCount ?? 0,
      manualEntryCount: input.manualEntryCount ?? 0,
      accuracyRate,
      startedAt: input.startedAt ?? now,
      completedAt: input.completedAt ?? null,
      updatedAt: now,
    })
    .returning({ id: aiPipelineRuns.id });

  return inserted.id;
}

export interface CrfApprovalReceipt {
  case_id?: string;
  values?: Record<string, { id?: string; origin?: string }>;
  edit_summary?: {
    total_slots?: number;
    origin_counts?: Record<string, number>;
    edited_slots?: number;
    edited_slot_codes?: string[];
    ai_proposed_slots?: number;
    ai_accepted_slots?: number;
    ai_overridden_slots?: number;
    overridden_slot_codes?: string[];
  };
}

export async function recordCrfApprovalMetrics(params: {
  caseId: string;
  view?: (CrfViewWithSources & { auto_review?: { eligible?: number }; model?: string | null }) | null;
  receipt: CrfApprovalReceipt;
  actorUserId?: string | null;
  actorRole?: string | null;
  submissionId?: string | null;
  patientProfileId?: string | null;
  studyId?: string | null;
  db?: DatabaseClient;
}): Promise<void> {
  const db = params.db ?? getDb();
  let run: typeof aiPipelineRuns.$inferSelect | undefined;

  if (params.submissionId) {
    const [bySub] = await db
      .select()
      .from(aiPipelineRuns)
      .where(eq(aiPipelineRuns.submissionId, params.submissionId))
      .orderBy(desc(aiPipelineRuns.createdAt))
      .limit(1);
    run = bySub;
  }
  if (!run && params.caseId) {
    const [byCase] = await db
      .select()
      .from(aiPipelineRuns)
      .where(eq(aiPipelineRuns.pipelineCaseId, params.caseId))
      .orderBy(desc(aiPipelineRuns.createdAt))
      .limit(1);
    run = byCase;
  }

  const submissionId = params.submissionId ?? run?.submissionId ?? null;
  let patientProfileId = params.patientProfileId ?? run?.patientProfileId ?? null;
  let studyId = params.studyId ?? run?.studyId ?? null;

  if (submissionId && (!patientProfileId || !studyId)) {
    const [subRow] = await db
      .select({
        profileId: patientProfiles.id,
        studyIdEncrypted: patientProfiles.studyIdEncrypted,
      })
      .from(crfSubmissions)
      .innerJoin(patientProfiles, eq(crfSubmissions.patientProfileId, patientProfiles.id))
      .where(eq(crfSubmissions.id, submissionId))
      .limit(1);
    if (subRow) {
      patientProfileId = patientProfileId ?? subRow.profileId;
      studyId = studyId ?? safeDecryptStudyId(subRow.studyIdEncrypted, subRow.profileId);
    }
  }

  const editSummary = params.receipt.edit_summary;
  const values = params.receipt.values ?? {};
  const originCounts = editSummary?.origin_counts ?? {};
  const unchangedCount =
    (originCounts.source ?? 0) +
    (originCounts.llm_suggestion ?? 0) +
    (originCounts.knowledge_rule ?? 0);
  const manualCrfCount = originCounts.manual_crf ?? 0;
  const manualEntryCount = originCounts.manual_entry ?? 0;
  const editedCount = editSummary?.origin_counts
    ? manualCrfCount
    : Math.max(0, (editSummary?.edited_slots ?? manualCrfCount) - manualEntryCount);
  const reviewedCount = unchangedCount + editedCount + manualEntryCount;

  const fieldSectionBySlot = new Map<string, string>();
  for (const field of params.view?.fields ?? []) {
    fieldSectionBySlot.set(field.slot, field.section || "crf_review");
  }

  const overriddenSet = new Set(editSummary?.overridden_slot_codes ?? []);
  const editRows: Array<{
    fieldCode: string;
    fieldSection: string;
    editSource: AiFieldEditSource;
    editKind: AiFieldEditKind;
    aiConfidence: number | null;
  }> = [];

  for (const [slot, item] of Object.entries(values)) {
    const origin = item?.origin ?? "";
    const isOverridden = overriddenSet.has(slot);
    if (!isOverridden && origin !== "manual_entry" && origin !== "manual_crf") {
      continue;
    }
    const editKind: AiFieldEditKind = isOverridden
      ? "overridden"
      : origin === "manual_entry"
        ? "manual_entry"
        : "manual_crf";
    editRows.push({
      fieldCode: slot,
      fieldSection: fieldSectionBySlot.get(slot) ?? "crf_review",
      editSource: "crf_approve",
      editKind,
      aiConfidence: null,
    });
  }

  let runId = run?.id ?? null;
  if (run || submissionId || patientProfileId) {
    runId = await upsertAiPipelineRun(
      {
        submissionId,
        patientProfileId,
        studyId,
        pipelineIntakeId: run?.pipelineIntakeId ?? null,
        pipelineCaseId: params.caseId,
        engine: run?.engine ?? (process.env.PIPELINE_ENGINE?.trim() || "gemini"),
        modelName: params.view?.model ?? run?.modelName ?? null,
        status: "completed",
        autoReviewEligibleCount:
          params.view?.auto_review?.eligible ?? run?.autoReviewEligibleCount ?? 0,
        reviewedFieldCount: reviewedCount,
        unchangedFieldCount: unchangedCount,
        editedFieldCount: editedCount,
        manualEntryCount,
        completedAt: run?.completedAt ?? new Date(),
      },
      db
    );
  }

  if (submissionId && patientProfileId && editRows.length > 0) {
    await db.insert(aiFieldEdits).values(
      editRows.map((row) => ({
        runId,
        submissionId,
        patientProfileId,
        studyId,
        fieldCode: row.fieldCode,
        fieldSection: row.fieldSection,
        editSource: row.editSource,
        editKind: row.editKind,
        aiConfidence: row.aiConfidence,
        actorUserId: params.actorUserId ?? null,
      }))
    );
  }

  await writeAuditLog(
    {
      actorUserId: params.actorUserId ?? null,
      actorRole: params.actorRole ?? "specialist",
      action: "ai_performance.crf_approved",
      targetType: submissionId ? "crf_submission" : "ai_pipeline_run",
      targetId: submissionId ?? runId,
      patientProfileId,
      studyId,
      metadata: {
        caseId: params.caseId,
        runId,
        reviewedFieldCount: reviewedCount,
        unchangedFieldCount: unchangedCount,
        editedFieldCount: editedCount,
        manualEntryCount,
        originCounts,
      },
    },
    db
  );
}

export interface DiffedFieldEdit {
  fieldCode: string;
  fieldSection: string;
  editSource: AiFieldEditSource;
  editKind: AiFieldEditKind;
  aiConfidence: number | null;
}

const MEDICAL_HISTORY_SAFE_KEYS = [
  "malignantDisease",
  "otherComorbidities",
  "familyAutoimmuneHistory",
  "fever",
  "feverType",
  "historyOfInfection",
  "treatmentStatus",
] as const;

const ORGANS_DAMAGE_SAFE_KEYS = [
  "skinMucosaAbnormality",
  "muscleDamage",
  "muscleBiopsyOther",
  "jointsDamage",
  "abnormalXray",
  "abnormalUltrasound",
  "jointDeformity",
  "jointsOther",
  "kidneysDamage",
  "renalBiopsyPerformed",
  "kidneysOther",
  "haematologicalDisorders",
  "cardiovascularAbnormality",
  "lungDamage",
  "lungIld",
  "lungPleuritis",
  "lungOther",
  "neuropsychiatricDisorders",
  "giDisorders",
] as const;

/** Strictly PII-free structural diff between two CRF records. Never captures raw field values. */
export function diffSubmissionEdits(
  before: SleCrfPatientRecord,
  after: SleCrfPatientRecord
): DiffedFieldEdit[] {
  const edits: DiffedFieldEdit[] = [];

  const beforeOcr = new Map(before.ocrFields.map((f) => [f.id, f]));
  for (const nextField of after.ocrFields) {
    const prevField = beforeOcr.get(nextField.id);
    if (!prevField) continue;
    const valueChanged =
      prevField.value !== nextField.value ||
      prevField.unit !== nextField.unit ||
      (prevField.secondaryValue ?? "") !== (nextField.secondaryValue ?? "");
    const statusChanged = prevField.status !== nextField.status;
    if (!valueChanged && !statusChanged) continue;

    let editKind: AiFieldEditKind = "corrected";
    if (prevField.status === "manual_required" && valueChanged) {
      editKind = "manual_entry";
    } else if (!valueChanged && statusChanged) {
      editKind = "tier_changed";
    }
    edits.push({
      fieldCode: nextField.code || nextField.id,
      fieldSection: nextField.sectionId || "ocr_fields",
      editSource: "submission_patch",
      editKind,
      aiConfidence:
        typeof nextField.confidence === "number" ? nextField.confidence : null,
    });
  }

  const beforeBlots = new Map(before.antibodyBlots.map((b) => [b.id, b]));
  for (const nextBlot of after.antibodyBlots) {
    const prevBlot = beforeBlots.get(nextBlot.id);
    if (!prevBlot) continue;
    const valueChanged =
      prevBlot.result !== nextBlot.result ||
      prevBlot.intensity !== nextBlot.intensity;
    const statusChanged = prevBlot.status !== nextBlot.status;
    if (!valueChanged && !statusChanged) continue;

    edits.push({
      fieldCode: nextBlot.code || nextBlot.id,
      fieldSection: "antibody_blots",
      editSource: "submission_patch",
      editKind:
        prevBlot.status === "manual_required" && valueChanged
          ? "manual_entry"
          : !valueChanged && statusChanged
            ? "tier_changed"
            : "corrected",
      aiConfidence:
        typeof nextBlot.confidence === "number" ? nextBlot.confidence : null,
    });
  }

  const beforeEular = new Map(before.eularAcrCriteria.map((c) => [c.id, c]));
  for (const nextCrit of after.eularAcrCriteria) {
    const prevCrit = beforeEular.get(nextCrit.id);
    if (prevCrit && prevCrit.checked !== nextCrit.checked) {
      edits.push({
        fieldCode: nextCrit.id,
        fieldSection: "eular_acr",
        editSource: "submission_patch",
        editKind: "corrected",
        aiConfidence: null,
      });
    }
  }

  const beforeSledai = new Map(before.sledai2kCriteria.map((c) => [c.id, c]));
  for (const nextCrit of after.sledai2kCriteria) {
    const prevCrit = beforeSledai.get(nextCrit.id);
    if (prevCrit && prevCrit.checked !== nextCrit.checked) {
      edits.push({
        fieldCode: nextCrit.id,
        fieldSection: "sledai_2k",
        editSource: "submission_patch",
        editKind: "corrected",
        aiConfidence: null,
      });
    }
  }

  for (const key of MEDICAL_HISTORY_SAFE_KEYS) {
    if (before[key] !== after[key]) {
      edits.push({
        fieldCode: `medicalHistory.${key}`,
        fieldSection: "medical_history",
        editSource: "submission_patch",
        editKind: "manual_entry",
        aiConfidence: null,
      });
    }
  }

  for (const key of ORGANS_DAMAGE_SAFE_KEYS) {
    if (before[key] !== after[key]) {
      edits.push({
        fieldCode: `organsDamage.${key}`,
        fieldSection: "organs_damage",
        editSource: "submission_patch",
        editKind: "manual_entry",
        aiConfidence: null,
      });
    }
  }

  return edits;
}

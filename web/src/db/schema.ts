import {
  type AnyPgColumn,
  boolean,
  index,
  integer,
  jsonb,
  pgSequence,
  pgTable,
  real,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  CrfAntibodyBlotRow,
  CrfCheckItem,
  CrfInfectionEpisode,
  CrfOcrField,
  CrfTreatmentRow,
  EularAcrCriterionItem,
  Sledai2kCriterionItem,
  YesNoUnknown,
} from "@/data/crfData";
import type { UserRole } from "@/data/mockData";

export interface CrfMedicalHistoryPayload {
  physician: string;
  nurse: string;
  malignantDisease: YesNoUnknown;
  malignantSpecify: string;
  otherComorbidities: YesNoUnknown;
  otherComorbiditiesSpecify: string;
  familyAutoimmuneHistory: YesNoUnknown;
  familyRelatives: {
    Father: boolean;
    Mother: boolean;
    Brother: boolean;
    Sister: boolean;
    Child: boolean;
    Others: boolean;
  };
  familyDiseaseSpecify: string;
  fever: YesNoUnknown;
  feverTempC: string;
  feverOnsetDate: string;
  feverType: "periodic" | "prolonged" | "others" | "";
  feverTypeSpecify: string;
  historyOfInfection: YesNoUnknown;
  infectionEpisodes: CrfInfectionEpisode[];
  treatmentStatus: YesNoUnknown;
  treatments: CrfTreatmentRow[];
}

export interface CrfOrgansDamagePayload {
  skinMucosaAbnormality: YesNoUnknown;
  skinMucosaItems: CrfCheckItem[];
  muscleDamage: YesNoUnknown;
  muscleBiopsyOther: YesNoUnknown;
  muscleBiopsySpecify: string;
  jointsDamage: YesNoUnknown;
  swollenJointsCount: string;
  tenderJointsCount: string;
  vasScore: string;
  abnormalXray: YesNoUnknown;
  abnormalXraySpecify: string;
  abnormalUltrasound: YesNoUnknown;
  abnormalUltrasoundSpecify: string;
  jointDeformity: YesNoUnknown;
  jointDeformitySpecify: string;
  jointsOther: YesNoUnknown;
  jointsOtherSpecify: string;
  kidneysDamage: YesNoUnknown;
  renalBiopsyPerformed: YesNoUnknown;
  renalBiopsyNote: string;
  renalBiopsyClasses: string[];
  kidneysOther: YesNoUnknown;
  kidneysOtherSpecify: string;
  haematologicalDisorders: YesNoUnknown;
  haematologicalSpecify: string;
  cardiovascularAbnormality: YesNoUnknown;
  cardiovascularItems: CrfCheckItem[];
  lungDamage: YesNoUnknown;
  lungIld: boolean;
  lungIldPatterns: string[];
  lungPleuritis: boolean;
  lungPleuritisSpecify: string;
  lungOther: boolean;
  lungOtherSpecify: string;
  neuropsychiatricDisorders: YesNoUnknown;
  neuropsychiatricItems: CrfCheckItem[];
  giDisorders: YesNoUnknown;
  giItems: CrfCheckItem[];
}

export interface EularAcrJsonPayload {
  anaEntryCriterionMet: boolean;
  criteria: EularAcrCriterionItem[];
}

// -----------------------------------------------------------------------------
// 1. Users & Authentication (Zone B PII Encrypted Columns + Blind Index)
// -----------------------------------------------------------------------------
export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    emailEncrypted: text("email_encrypted"),
    emailBlindIndex: text("email_blind_index").unique(),
    phoneEncrypted: text("phone_encrypted"),
    phoneBlindIndex: text("phone_blind_index").unique(),
    fullNameEncrypted: text("full_name_encrypted").notNull(),
    passwordHash: text("password_hash").notNull(),
    role: text("role").$type<UserRole>().notNull(),
    title: text("title").notNull(),
    departmentOrRegistryId: text("department_or_registry_id").notNull(),
    badgeText: text("badge_text").notNull(),
    consentSigned: boolean("consent_signed").notNull().default(false),
    consentSignedAt: timestamp("consent_signed_at", { withTimezone: true }),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("users_role_idx").on(table.role)]
);

export const phoneOtps = pgTable(
  "phone_otps",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    phoneBlindIndex: text("phone_blind_index").notNull(),
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("phone_otps_phone_created_idx").on(table.phoneBlindIndex, table.createdAt),
    index("phone_otps_expires_at_idx").on(table.expiresAt),
  ]
);

// -----------------------------------------------------------------------------
// 2. Opaque Database-Backed Sessions (Stores SHA-256 Token Hash Only)
// -----------------------------------------------------------------------------
export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("sessions_user_id_idx").on(table.userId),
    index("sessions_expires_at_idx").on(table.expiresAt),
  ]
);

// -----------------------------------------------------------------------------
// 3. Persistent Brute-Force Rate Limiting
// -----------------------------------------------------------------------------
export const authRateLimits = pgTable("auth_rate_limits", {
  key: text("key").primaryKey(),
  attemptCount: integer("attempt_count").notNull().default(0),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
});

// -----------------------------------------------------------------------------
// 4. Immutable Clinical & Security Audit Trail (No Plaintext PII in Metadata)
// -----------------------------------------------------------------------------
export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    actorUserId: uuid("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    actorRole: text("actor_role"),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    patientProfileId: uuid("patient_profile_id").references(
      (): AnyPgColumn => patientProfiles.id,
      { onDelete: "set null" }
    ),
    studyId: text("study_id"),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("audit_logs_actor_created_idx").on(table.actorUserId, table.createdAt),
    index("audit_logs_action_created_idx").on(table.action, table.createdAt),
    index("audit_logs_patient_created_idx").on(table.patientProfileId, table.createdAt),
    index("audit_logs_study_created_idx").on(table.studyId, table.createdAt),
  ]
);

// -----------------------------------------------------------------------------
// 5. Patient Cohort Profiles (Encrypted Study ID / Name / ICF Date + Non-PII Metrics)
// -----------------------------------------------------------------------------
/** Numbers Study IDs SLER-001, SLER-002, … (submissionsService.nextStudyId). */
export const studyIdSeq = pgSequence("study_id_seq", { startWith: 1, minValue: 1 });

export const patientProfiles = pgTable(
  "patient_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    studyIdEncrypted: text("study_id_encrypted").notNull(),
    studyIdBlindIndex: text("study_id_blind_index").notNull().unique(),
    patientNameEncrypted: text("patient_name_encrypted").notNull(),
    icfSignedDateEncrypted: text("icf_signed_date_encrypted").notNull(),
    age: integer("age"),
    gender: text("gender").$type<"Female" | "Male" | "">(),
    heightCm: real("height_cm"),
    weightKg: real("weight_kg"),
    bmi: real("bmi"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("patient_profiles_user_idx").on(table.userId)]
);

// -----------------------------------------------------------------------------
// 6. Hybrid SQL + JSONB SLE e-CRF Submissions (Zone B HIV Vault + Zone C JSONB)
// -----------------------------------------------------------------------------
/**
 * none: not sent (no images yet, or documents the backend cannot read)
 * privacy_check: local crop/redaction proposals running
 * privacy_review: an image needs a specialist to review what is sent
 * processing: intake created and OCR/extraction running in the backend
 * completed: extraction finished; values await specialist review
 * failed: backend error; a specialist must look
 */
export type PipelineStatus =
  | "none"
  | "privacy_check"
  | "privacy_review"
  | "processing"
  | "completed"
  | "failed";

export const crfSubmissions = pgTable(
  "crf_submissions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    legacyRecordKey: text("legacy_record_key").unique(),
    patientProfileId: uuid("patient_profile_id")
      .notNull()
      .references(() => patientProfiles.id, { onDelete: "cascade" }),
    assignedSpecialistId: uuid("assigned_specialist_id").references(
      () => users.id,
      { onDelete: "set null" }
    ),
    status: text("status")
      .$type<"pending_doctor_review" | "approved">()
      .notNull()
      .default("pending_doctor_review"),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    signedOffByUserId: uuid("signed_off_by_user_id").references(
      () => users.id,
      { onDelete: "set null" }
    ),
    signedOffByName: text("signed_off_by_name"),
    signedOffRole: text("signed_off_role"),
    signedOffAt: timestamp("signed_off_at", { withTimezone: true }),
    eularTotalScore: integer("eular_total_score").notNull().default(0),
    eularClassifiedSle: boolean("eular_classified_sle").notNull().default(false),
    sledaiTotalScore: integer("sledai_total_score").notNull().default(0),
    sledaiActivityTier: text("sledai_activity_tier")
      .notNull()
      .default("No Activity (0 pts)"),
    /** Zone B encrypted HIV Ag/Ab status — stripped from plain ocrFieldsJson at rest */
    hivStatusEncrypted: text("hiv_status_encrypted"),
    medicalHistoryJson: jsonb("medical_history_json")
      .$type<CrfMedicalHistoryPayload>()
      .notNull(),
    organsDamageJson: jsonb("organs_damage_json")
      .$type<CrfOrgansDamagePayload>()
      .notNull(),
    ocrFieldsJson: jsonb("ocr_fields_json").$type<CrfOcrField[]>().notNull(),
    antibodyBlotsJson: jsonb("antibody_blots_json")
      .$type<CrfAntibodyBlotRow[]>()
      .notNull(),
    eularAcrJson: jsonb("eular_acr_json")
      .$type<EularAcrJsonPayload>()
      .notNull(),
    sledai2kJson: jsonb("sledai_2k_json")
      .$type<Sledai2kCriterionItem[]>()
      .notNull(),
    lastUpdatedAt: timestamp("last_updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    /** Python OCR/CRF backend intake for this submission (see lib/intakeOrchestrator). */
    pipelineIntakeId: text("pipeline_intake_id"),
    pipelineStatus: text("pipeline_status")
      .$type<PipelineStatus>()
      .notNull()
      .default("none"),
    /** Specialist-only diagnostic; never returned to patient accounts. */
    pipelineError: text("pipeline_error"),
    /** First time any specialist opened this submission; NULL = "Hồ sơ mới". */
    firstOpenedAt: timestamp("first_opened_at", { withTimezone: true }),
    firstOpenedByUserId: uuid("first_opened_by_user_id").references(
      () => users.id,
      { onDelete: "set null" }
    ),
  },
  (table) => [
    index("crf_submissions_pipeline_status_idx").on(table.pipelineStatus),
    index("crf_submissions_ocr_fields_gin_idx").using("gin", table.ocrFieldsJson),
    index("crf_submissions_status_idx").on(table.status),
    index("crf_submissions_patient_idx").on(table.patientProfileId),
    index("crf_submissions_first_opened_idx").on(table.firstOpenedAt),
  ]
);

// -----------------------------------------------------------------------------
// 7. Envelope-Encrypted Document Vault Metadata (Phase 2 S3/MinIO)
// -----------------------------------------------------------------------------
export const uploadedDocuments = pgTable(
  "uploaded_documents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    submissionId: uuid("submission_id")
      .notNull()
      .references(() => crfSubmissions.id, { onDelete: "cascade" }),
    uploadedByUserId: uuid("uploaded_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull().default(0),
    isImage: boolean("is_image").notNull().default(false),
    storageProvider: text("storage_provider")
      .$type<"minio" | "s3" | "sample" | "local">()
      .notNull()
      .default("sample"),
    storageKey: text("storage_key").notNull(),
    wrappedDek: text("wrapped_dek"),
    fileIv: text("file_iv"),
    fileAuthTag: text("file_auth_tag"),
    sha256: text("sha256"),
    ocrJobStatus: text("ocr_job_status")
      .$type<"pending" | "completed" | "failed">()
      .notNull()
      .default("completed"),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("uploaded_documents_submission_idx").on(table.submissionId)]
);

// -----------------------------------------------------------------------------
// 8. AI Pipeline Telemetry & PII-Free Field Edit Analytics
// -----------------------------------------------------------------------------
export type AiPipelineRunStatus =
  | "privacy_check"
  | "privacy_review"
  | "queued"
  | "processing"
  | "completed"
  | "failed";

export const aiPipelineRuns = pgTable(
  "ai_pipeline_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    submissionId: uuid("submission_id").references(() => crfSubmissions.id, {
      onDelete: "cascade",
    }),
    patientProfileId: uuid("patient_profile_id").references(
      () => patientProfiles.id,
      { onDelete: "set null" }
    ),
    studyId: text("study_id"),
    pipelineIntakeId: text("pipeline_intake_id").unique(),
    pipelineCaseId: text("pipeline_case_id"),
    engine: text("engine").notNull().default("gemini"),
    modelName: text("model_name"),
    status: text("status")
      .$type<AiPipelineRunStatus>()
      .notNull()
      .default("queued"),
    documentCount: integer("document_count").notNull().default(0),
    ocrDurationMs: real("ocr_duration_ms"),
    deidDurationMs: real("deid_duration_ms"),
    aiExtractionDurationMs: real("ai_extraction_duration_ms"),
    totalDurationMs: real("total_duration_ms"),
    deidBlockedCount: integer("deid_blocked_count").notNull().default(0),
    deidHeldCount: integer("deid_held_count").notNull().default(0),
    extractedFieldCount: integer("extracted_field_count").notNull().default(0),
    autoReviewEligibleCount: integer("auto_review_eligible_count")
      .notNull()
      .default(0),
    ocrAgreementCount: integer("ocr_agreement_count").notNull().default(0),
    ocrDisagreementCount: integer("ocr_disagreement_count").notNull().default(0),
    reviewedFieldCount: integer("reviewed_field_count").notNull().default(0),
    unchangedFieldCount: integer("unchanged_field_count").notNull().default(0),
    editedFieldCount: integer("edited_field_count").notNull().default(0),
    manualEntryCount: integer("manual_entry_count").notNull().default(0),
    accuracyRate: real("accuracy_rate"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("ai_pipeline_runs_submission_idx").on(table.submissionId),
    index("ai_pipeline_runs_patient_idx").on(table.patientProfileId),
    index("ai_pipeline_runs_study_idx").on(table.studyId),
    index("ai_pipeline_runs_case_idx").on(table.pipelineCaseId),
    index("ai_pipeline_runs_created_idx").on(table.createdAt),
    index("ai_pipeline_runs_engine_idx").on(table.engine, table.modelName),
  ]
);

export type AiFieldEditSource =
  | "crf_approve"
  | "submission_patch"
  | "pipeline_sync";

export type AiFieldEditKind =
  | "corrected"
  | "manual_entry"
  | "manual_crf"
  | "overridden"
  | "rejected"
  | "tier_changed";

/** Strictly PII-free field-level edit log (no raw values, no names, no reasons). */
export const aiFieldEdits = pgTable(
  "ai_field_edits",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id").references(() => aiPipelineRuns.id, {
      onDelete: "cascade",
    }),
    submissionId: uuid("submission_id")
      .notNull()
      .references(() => crfSubmissions.id, { onDelete: "cascade" }),
    patientProfileId: uuid("patient_profile_id")
      .notNull()
      .references(() => patientProfiles.id, { onDelete: "cascade" }),
    studyId: text("study_id"),
    fieldCode: text("field_code").notNull(),
    fieldSection: text("field_section").notNull(),
    editSource: text("edit_source").$type<AiFieldEditSource>().notNull(),
    editKind: text("edit_kind").$type<AiFieldEditKind>().notNull(),
    aiConfidence: real("ai_confidence"),
    actorUserId: uuid("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("ai_field_edits_run_idx").on(table.runId),
    index("ai_field_edits_submission_idx").on(table.submissionId),
    index("ai_field_edits_patient_idx").on(table.patientProfileId, table.createdAt),
    index("ai_field_edits_field_idx").on(table.fieldCode, table.fieldSection),
  ]
);

import { and, desc, eq, gte, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { getDb, type DatabaseClient } from "@/db";
import {
  aiFieldEdits,
  aiPipelineRuns,
  auditLogs,
  crfSubmissions,
  patientProfiles,
} from "@/db/schema";
import { sanitizeCsvCell } from "@/lib/adminCsv";
import { AdminError } from "@/lib/adminService";
import {
  computeAccuracyRate,
  safeDecryptStudyId,
  upsertAiPipelineRun,
  type PythonAiPerformanceResponse,
} from "@/lib/aiTelemetry";
import { writeAuditLog } from "@/lib/audit";
import { fetchPythonAiPerformanceMetrics } from "@/lib/pipeline";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Lanczos approximation of ln(Gamma(z)) for exact binomial Clopper-Pearson CDF. */
function lgamma(z: number): number {
  const g = 7;
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return (
      Math.log(Math.PI / Math.sin(Math.PI * z)) - lgamma(1 - z)
    );
  }
  const x = z - 1;
  let sum = c[0];
  for (let i = 1; i < g + 2; i += 1) {
    sum += c[i] / (x + i);
  }
  const t = x + g + 0.5;
  return (
    0.5 * Math.log(2 * Math.PI) +
    (x + 0.5) * Math.log(t) -
    t +
    Math.log(sum)
  );
}

export function quantile(sorted: readonly number[], p: number): number | null {
  if (!sorted.length) return null;
  if (sorted.length === 1) return round2(sorted[0]);
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return round2(sorted[lo]);
  return round2(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo));
}

export interface LatencyDistribution {
  count: number;
  min: number | null;
  max: number | null;
  mean: number | null;
  stddev: number | null;
  iqr: number | null;
  q1: number | null;
  q3: number | null;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
}

export function computeDistribution(values: readonly (number | null | undefined)[]): LatencyDistribution {
  const nums = values
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);

  if (!nums.length) {
    return {
      count: 0,
      min: null,
      max: null,
      mean: null,
      stddev: null,
      iqr: null,
      q1: null,
      q3: null,
      p50: null,
      p90: null,
      p95: null,
      p99: null,
    };
  }

  const n = nums.length;
  const sum = nums.reduce((acc, v) => acc + v, 0);
  const meanVal = sum / n;
  const variance =
    n > 1
      ? nums.reduce((acc, v) => acc + (v - meanVal) ** 2, 0) / (n - 1)
      : 0;
  const q1 = quantile(nums, 0.25);
  const q3 = quantile(nums, 0.75);
  const iqr = q1 !== null && q3 !== null ? round2(q3 - q1) : null;

  return {
    count: n,
    min: round2(nums[0]),
    max: round2(nums[n - 1]),
    mean: round2(meanVal),
    stddev: round2(Math.sqrt(variance)),
    iqr,
    q1,
    q3,
    p50: quantile(nums, 0.5),
    p90: quantile(nums, 0.9),
    p95: quantile(nums, 0.95),
    p99: quantile(nums, 0.99),
  };
}

export interface WilsonInterval {
  rate: number | null;
  lower: number | null;
  upper: number | null;
}

/** Two-sided Wilson 95% confidence interval for exact-match AI accuracy. */
export function wilsonScoreInterval(
  successes: number,
  total: number,
  z = 1.959963984540054
): WilsonInterval {
  if (total <= 0) return { rate: null, lower: null, upper: null };
  const clamped = Math.max(0, Math.min(total, successes));
  const p = clamped / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half =
    (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return {
    rate: round4(p),
    lower: round4(Math.max(0, center - half)),
    upper: round4(Math.min(1, center + half)),
  };
}

/** One-sided exact binomial (Clopper-Pearson) upper error bound matching calibration.py. */
export function clopperPearsonErrorUpper(
  errors: number,
  count: number,
  alpha = 0.05
): number {
  if (count <= 0 || errors >= count) return 1.0;
  if (errors <= 0) return round4(-Math.expm1(Math.log(alpha) / count));

  const cdf = (p: number): number => {
    const logs: number[] = [];
    for (let k = 0; k <= errors; k += 1) {
      logs.push(
        lgamma(count + 1) -
          lgamma(k + 1) -
          lgamma(count - k + 1) +
          k * Math.log(p) +
          (count - k) * Math.log1p(-p)
      );
    }
    const peak = Math.max(...logs);
    return (
      Math.exp(peak) *
      logs.reduce((acc, x) => acc + Math.exp(x - peak), 0)
    );
  };

  let low = errors / count;
  let high = 1.0;
  for (let i = 0; i < 70; i += 1) {
    const mid = (low + high) / 2;
    if (cdf(mid) > alpha) low = mid;
    else high = mid;
  }
  return round4((low + high) / 2);
}

/** Upper Tukey IQR fence (Q3 + 1.5 * IQR). Returns null when fewer than 4 points or IQR <= 0. */
export function tukeyUpperFence(values: readonly (number | null | undefined)[]): number | null {
  const nums = values
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (nums.length < 4) return null;
  const q1 = quantile(nums, 0.25);
  const q3 = quantile(nums, 0.75);
  if (q1 === null || q3 === null) return null;
  const iqr = q3 - q1;
  if (iqr <= 0) return null;
  return round2(q3 + 1.5 * iqr);
}

export type EditBucketLabel = "0" | "1-2" | "3-5" | "6-10" | "11+";

export interface EditHistogramBucket {
  bucket: EditBucketLabel;
  count: number;
}

export function buildEditHistogram(editCounts: readonly number[]): EditHistogramBucket[] {
  const counts: Record<EditBucketLabel, number> = {
    "0": 0,
    "1-2": 0,
    "3-5": 0,
    "6-10": 0,
    "11+": 0,
  };
  for (const n of editCounts) {
    if (n <= 0) counts["0"] += 1;
    else if (n <= 2) counts["1-2"] += 1;
    else if (n <= 5) counts["3-5"] += 1;
    else if (n <= 10) counts["6-10"] += 1;
    else counts["11+"] += 1;
  }
  return (["0", "1-2", "3-5", "6-10", "11+"] as const).map((bucket) => ({
    bucket,
    count: counts[bucket],
  }));
}

export const SLA_TOTAL_DURATION_MS = 180_000;
export const LOW_ACCURACY_THRESHOLD = 0.7;

export type AnomalyFlag =
  | "latency_tukey_outlier"
  | "latency_sla_exceeded"
  | "edit_tukey_outlier"
  | "low_accuracy"
  | "pipeline_failed"
  | "deid_blocked";

export interface PatientAiPerformanceRow {
  patientProfileId: string | null;
  studyId: string;
  submissionId: string | null;
  runId: string;
  pipelineIntakeId: string | null;
  engine: string;
  modelName: string | null;
  status: string;
  documentCount: number;
  ocrDurationMs: number | null;
  deidDurationMs: number | null;
  aiExtractionDurationMs: number | null;
  totalDurationMs: number | null;
  deidBlockedCount: number;
  deidHeldCount: number;
  extractedFieldCount: number;
  autoReviewEligibleCount: number;
  ocrAgreementCount: number;
  ocrDisagreementCount: number;
  reviewedFieldCount: number;
  unchangedFieldCount: number;
  editedFieldCount: number;
  manualEntryCount: number;
  totalEdits: number;
  editRatePerField: number | null;
  accuracyRate: number | null;
  isAnomaly: boolean;
  anomalyFlags: AnomalyFlag[];
  createdAt: string;
  completedAt: string | null;
}

export interface FieldHotspot {
  fieldCode: string;
  fieldSection: string;
  editCount: number;
  correctedCount: number;
  manualEntryCount: number;
  manualCrfCount: number;
  overriddenCount: number;
  avgConfidence: number | null;
}

export interface TrendBucket {
  period: string;
  runCount: number;
  completedCount: number;
  failedCount: number;
  accuracyRate: number | null;
  avgTotalDurationMs: number | null;
  p50TotalDurationMs: number | null;
  p95TotalDurationMs: number | null;
  totalEdits: number;
  editRate: number | null;
}

export interface EngineModelComparison {
  engine: string;
  modelName: string;
  runCount: number;
  completedCount: number;
  failedCount: number;
  accuracyRate: number | null;
  wilson95: WilsonInterval;
  p50TotalDurationMs: number | null;
  p95TotalDurationMs: number | null;
  avgOcrDurationMs: number | null;
  avgDeidDurationMs: number | null;
  avgAiExtractionDurationMs: number | null;
  avgEditsPerRun: number | null;
  ocrAgreementRate: number | null;
}

export interface AdminAiPerformanceResult {
  generatedAt: string;
  pythonSync: {
    syncedCount: number;
    pythonOnline: boolean;
    pythonGeneratedAt: string | null;
  };
  filters: {
    dateFrom: string;
    dateTo: string;
    engine: string;
    model: string;
    patientId: string;
    studyId: string;
    anomaliesOnly: boolean;
  };
  kpis: {
    totalRuns: number;
    completedRuns: number;
    failedRuns: number;
    uniquePatients: number;
    reviewedFieldTotal: number;
    unchangedFieldTotal: number;
    editedFieldTotal: number;
    manualEntryTotal: number;
    accuracyRate: number | null;
    accuracyWilson95: WilsonInterval;
    clopperPearsonErrorUpper95: number;
    stpRate: number | null;
    stpCount: number;
    stpDenominator: number;
    ocrAgreementRate: number | null;
    autoReviewEligibilityRate: number | null;
    medianEditsPerPatient: number | null;
    iqrEditsPerPatient: number | null;
    p90EditsPerPatient: number | null;
    medianTotalDurationMs: number | null;
    p95TotalDurationMs: number | null;
    anomalyCount: number;
    deidBlockedTotal: number;
    deidHeldTotal: number;
  };
  stageLatencies: {
    ocr: LatencyDistribution;
    deid: LatencyDistribution;
    aiExtraction: LatencyDistribution;
    total: LatencyDistribution;
  };
  thresholds: {
    latencyTukeyUpperMs: number | null;
    editsTukeyUpper: number | null;
    latencySlaMs: number;
    lowAccuracyThreshold: number;
  };
  editHistogram: EditHistogramBucket[];
  fieldHotspots: FieldHotspot[];
  trends: {
    daily: TrendBucket[];
    weekly: TrendBucket[];
  };
  modelComparison: EngineModelComparison[];
  anomalies: PatientAiPerformanceRow[];
  patients: PatientAiPerformanceRow[];
  availableEngines: string[];
  availableModels: string[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
    hasPreviousPage: boolean;
    hasNextPage: boolean;
  };
}

export const adminAiPerformanceQuerySchema = z.object({
  dateFrom: z.string().trim().max(40).optional().default(""),
  dateTo: z.string().trim().max(40).optional().default(""),
  engine: z.string().trim().max(60).optional().default("all"),
  model: z.string().trim().max(160).optional().default("all"),
  patientId: z.string().trim().max(64).optional().default(""),
  studyId: z.string().trim().max(64).optional().default(""),
  anomaliesOnly: z
    .union([z.boolean(), z.enum(["true", "false", "1", "0", ""])])
    .optional()
    .default(false)
    .transform((v) => v === true || v === "true" || v === "1"),
  sync: z
    .union([z.boolean(), z.enum(["true", "false", "1", "0", ""])])
    .optional()
    .default(false)
    .transform((v) => v === true || v === "true" || v === "1"),
  format: z.enum(["json", "csv"]).optional().default("json"),
  page: z.coerce.number().int().min(1).max(1000).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(20),
});

export type AdminAiPerformanceQuery = z.infer<typeof adminAiPerformanceQuerySchema>;

function parseDateBoundary(value: string, endOfDay: boolean): Date | null {
  if (!value) return null;
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? `${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`
    : value;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    throw new AdminError(400, "Invalid date filter format.");
  }
  return date;
}

function isoWeekKey(date: Date): string {
  const utc = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  );
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(
    ((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7
  );
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function buildTrendBuckets(
  rows: readonly PatientAiPerformanceRow[],
  granularity: "daily" | "weekly"
): TrendBucket[] {
  const grouped = new Map<string, PatientAiPerformanceRow[]>();
  for (const row of rows) {
    const dt = new Date(row.createdAt);
    const key =
      granularity === "daily"
        ? dt.toISOString().slice(0, 10)
        : isoWeekKey(dt);
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }
  return Array.from(grouped.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([period, items]) => {
      const reviewed = items.reduce((s, r) => s + r.reviewedFieldCount, 0);
      const unchanged = items.reduce((s, r) => s + r.unchangedFieldCount, 0);
      const totalEdits = items.reduce((s, r) => s + r.totalEdits, 0);
      const extracted = items.reduce((s, r) => s + r.extractedFieldCount, 0);
      const latency = computeDistribution(items.map((r) => r.totalDurationMs));
      return {
        period,
        runCount: items.length,
        completedCount: items.filter((r) => r.status === "completed").length,
        failedCount: items.filter((r) => r.status === "failed").length,
        accuracyRate: computeAccuracyRate(unchanged, reviewed),
        avgTotalDurationMs: latency.mean,
        p50TotalDurationMs: latency.p50,
        p95TotalDurationMs: latency.p95,
        totalEdits,
        editRate: extracted > 0 ? round4(totalEdits / extracted) : null,
      };
    });
}

export async function syncFromPythonAiPerformance(
  db: DatabaseClient = getDb(),
  fetchMetrics: () => Promise<PythonAiPerformanceResponse | null> = () =>
    fetchPythonAiPerformanceMetrics(),
  actorUserId?: string | null
): Promise<{
  syncedCount: number;
  pythonOnline: boolean;
  pythonGeneratedAt: string | null;
}> {
  const data = await fetchMetrics();
  if (!data) {
    return { syncedCount: 0, pythonOnline: false, pythonGeneratedAt: null };
  }

  const caseMap = new Map(
    (data.cases ?? []).map((c) => [c.case_id, c])
  );

  // Match existing Next.js submissions via pipelineIntakeId
  const subRows = await db
    .select({
      submissionId: crfSubmissions.id,
      pipelineIntakeId: crfSubmissions.pipelineIntakeId,
      patientProfileId: crfSubmissions.patientProfileId,
      studyIdEncrypted: patientProfiles.studyIdEncrypted,
    })
    .from(crfSubmissions)
    .innerJoin(patientProfiles, eq(crfSubmissions.patientProfileId, patientProfiles.id));

  const subByIntake = new Map(
    subRows
      .filter((r) => Boolean(r.pipelineIntakeId))
      .map((r) => [r.pipelineIntakeId as string, r])
  );

  let syncedCount = 0;
  for (const intake of data.intakes ?? []) {
    const matchedSub = subByIntake.get(intake.job_id);
    const caseMetric = intake.case_id ? caseMap.get(intake.case_id) : undefined;
    const studyId = matchedSub
      ? safeDecryptStudyId(matchedSub.studyIdEncrypted, matchedSub.patientProfileId)
      : caseMetric?.study_id ?? caseMetric?.registry_code ?? intake.registry_code ?? null;

    const obs = caseMetric?.observation_metrics;
    const crf = caseMetric?.crf_metrics;
    const obsReviewed = obs
      ? obs.accepted_unchanged + obs.corrected + obs.rejected
      : 0;
    const crfOrigin = crf?.origin_counts ?? {};
    const crfUnchanged =
      (crfOrigin.source ?? 0) +
      (crfOrigin.llm_suggestion ?? 0) +
      (crfOrigin.knowledge_rule ?? 0);
    const crfManualEntry = crf?.reviewed ? (crfOrigin.manual_entry ?? 0) : 0;
    const crfNonManualEdits = crf?.reviewed
      ? crfOrigin.manual_crf !== undefined
        ? crfOrigin.manual_crf
        : Math.max(0, crf.edit_count - crfManualEntry)
      : 0;
    const reviewed =
      obsReviewed +
      (crf?.reviewed ? crfUnchanged + crfNonManualEdits + crfManualEntry : 0);
    const unchanged = (obs?.accepted_unchanged ?? 0) + crfUnchanged;
    const edited = (obs?.corrected ?? 0) + crfNonManualEdits;
    const manualEntry = crfManualEntry;

    const status =
      intake.status === "completed"
        ? "completed"
        : intake.status === "failed" || intake.status === "needs_attention"
          ? "failed"
          : "processing";

    await upsertAiPipelineRun(
      {
        submissionId: matchedSub?.submissionId ?? null,
        patientProfileId: matchedSub?.patientProfileId ?? null,
        studyId,
        pipelineIntakeId: intake.job_id,
        pipelineCaseId: intake.case_id,
        engine: intake.engine ?? caseMetric?.latest_engine ?? "gemini",
        modelName: intake.model ?? caseMetric?.latest_model ?? null,
        status,
        documentCount: intake.uploaded_files ?? intake.expected_files ?? 0,
        ocrDurationMs: intake.ocr_duration_ms ?? null,
        deidDurationMs: intake.deid_duration_ms ?? null,
        aiExtractionDurationMs: intake.ai_extraction_duration_ms ?? null,
        totalDurationMs: intake.total_duration_ms ?? null,
        deidBlockedCount: intake.deid_blocked_count ?? 0,
        extractedFieldCount: intake.observations ?? obs?.total ?? 0,
        ocrAgreementCount: Number(intake.ocr_agreement?.match ?? 0),
        ocrDisagreementCount: Math.max(
          Number(intake.ocr_agreement?.mismatch ?? 0),
          Number(intake.ocr_agreement?.disagreements ?? 0)
        ),
        reviewedFieldCount: reviewed,
        unchangedFieldCount: unchanged,
        editedFieldCount: edited,
        manualEntryCount: manualEntry,
        startedAt: intake.started_at_utc
          ? new Date(intake.started_at_utc)
          : intake.created_at_utc
            ? new Date(intake.created_at_utc)
            : undefined,
        completedAt: intake.completed_at_utc
          ? new Date(intake.completed_at_utc)
          : status === "completed" || status === "failed"
            ? new Date()
            : null,
      },
      db
    );
    syncedCount += 1;
  }

  await writeAuditLog(
    {
      actorUserId: actorUserId ?? null,
      actorRole: actorUserId ? "admin" : "system",
      action: "ai_performance.metrics_synced",
      targetType: "system",
      metadata: {
        syncedCount,
        pythonGeneratedAt: data.generated_at_utc,
      },
    },
    db
  );

  return {
    syncedCount,
    pythonOnline: true,
    pythonGeneratedAt: data.generated_at_utc ?? null,
  };
}

export async function queryAdminAiPerformance(
  rawQuery: Partial<AdminAiPerformanceQuery> = {},
  options: {
    db?: DatabaseClient;
    fetchPythonMetrics?: () => Promise<PythonAiPerformanceResponse | null>;
    actorUserId?: string | null;
  } = {}
): Promise<AdminAiPerformanceResult> {
  const db = options.db ?? getDb();
  const query = adminAiPerformanceQuerySchema.parse(rawQuery);
  const dateFrom = parseDateBoundary(query.dateFrom, false);
  const dateTo = parseDateBoundary(query.dateTo, true);

  if (query.patientId && !UUID_RE.test(query.patientId)) {
    throw new AdminError(400, "Invalid patient profile identifier.");
  }

  const pythonSync = query.sync
    ? await syncFromPythonAiPerformance(
        db,
        options.fetchPythonMetrics,
        options.actorUserId
      )
    : { syncedCount: 0, pythonOnline: false, pythonGeneratedAt: null };

  const allRunsRaw = await db
    .select({
      run: aiPipelineRuns,
      studyIdEncrypted: patientProfiles.studyIdEncrypted,
    })
    .from(aiPipelineRuns)
    .leftJoin(
      patientProfiles,
      eq(aiPipelineRuns.patientProfileId, patientProfiles.id)
    )
    .orderBy(desc(aiPipelineRuns.createdAt));

  const availableEngines = Array.from(
    new Set(allRunsRaw.map((r) => r.run.engine).filter(Boolean))
  ).sort();
  const availableModels = Array.from(
    new Set(
      allRunsRaw
        .map((r) => r.run.modelName)
        .filter((m): m is string => Boolean(m))
    )
  ).sort();

  // Filter runs in TypeScript after resolving pseudonymous studyId cleanly
  const filteredRuns = allRunsRaw.filter(({ run, studyIdEncrypted }) => {
    if (dateFrom && run.createdAt < dateFrom) return false;
    if (dateTo && run.createdAt > dateTo) return false;
    if (query.engine !== "all" && run.engine !== query.engine) return false;
    if (query.model !== "all" && (run.modelName ?? "") !== query.model) {
      return false;
    }
    if (query.patientId && run.patientProfileId !== query.patientId) {
      return false;
    }
    if (query.studyId) {
      const resolvedStudyId =
        run.studyId ??
        (run.patientProfileId && studyIdEncrypted
          ? safeDecryptStudyId(studyIdEncrypted, run.patientProfileId)
          : null);
      if (
        !resolvedStudyId ||
        !resolvedStudyId.toLowerCase().includes(query.studyId.toLowerCase())
      ) {
        return false;
      }
    }
    return true;
  });

  // Compute Tukey IQR fences over filtered runs before applying anomaliesOnly filter
  const latencyTukeyUpperMs = tukeyUpperFence(
    filteredRuns.map((r) => r.run.totalDurationMs)
  );
  const editsTukeyUpper = tukeyUpperFence(
    filteredRuns.map((r) => r.run.editedFieldCount + r.run.manualEntryCount)
  );

  const enrichedRows: PatientAiPerformanceRow[] = filteredRuns.map(
    ({ run, studyIdEncrypted }) => {
      const resolvedStudyId =
        run.studyId ??
        (run.patientProfileId && studyIdEncrypted
          ? safeDecryptStudyId(studyIdEncrypted, run.patientProfileId)
          : null) ??
        "UNASSIGNED";

      const totalEdits = run.editedFieldCount + run.manualEntryCount;
      const accuracyRate = computeAccuracyRate(
        run.unchangedFieldCount,
        run.reviewedFieldCount
      );
      const flags: AnomalyFlag[] = [];
      if (
        latencyTukeyUpperMs !== null &&
        typeof run.totalDurationMs === "number" &&
        run.totalDurationMs > latencyTukeyUpperMs
      ) {
        flags.push("latency_tukey_outlier");
      }
      if (
        typeof run.totalDurationMs === "number" &&
        run.totalDurationMs > SLA_TOTAL_DURATION_MS
      ) {
        flags.push("latency_sla_exceeded");
      }
      if (editsTukeyUpper !== null && totalEdits > editsTukeyUpper) {
        flags.push("edit_tukey_outlier");
      }
      if (
        accuracyRate !== null &&
        run.reviewedFieldCount >= 5 &&
        accuracyRate < LOW_ACCURACY_THRESHOLD
      ) {
        flags.push("low_accuracy");
      }
      if (run.status === "failed") {
        flags.push("pipeline_failed");
      }
      if (run.deidBlockedCount > 0) {
        flags.push("deid_blocked");
      }

      return {
        patientProfileId: run.patientProfileId,
        studyId: resolvedStudyId,
        submissionId: run.submissionId,
        runId: run.id,
        pipelineIntakeId: run.pipelineIntakeId,
        engine: run.engine,
        modelName: run.modelName,
        status: run.status,
        documentCount: run.documentCount,
        ocrDurationMs: run.ocrDurationMs,
        deidDurationMs: run.deidDurationMs,
        aiExtractionDurationMs: run.aiExtractionDurationMs,
        totalDurationMs: run.totalDurationMs,
        deidBlockedCount: run.deidBlockedCount,
        deidHeldCount: run.deidHeldCount,
        extractedFieldCount: run.extractedFieldCount,
        autoReviewEligibleCount: run.autoReviewEligibleCount,
        ocrAgreementCount: run.ocrAgreementCount,
        ocrDisagreementCount: run.ocrDisagreementCount,
        reviewedFieldCount: run.reviewedFieldCount,
        unchangedFieldCount: run.unchangedFieldCount,
        editedFieldCount: run.editedFieldCount,
        manualEntryCount: run.manualEntryCount,
        totalEdits,
        editRatePerField:
          run.extractedFieldCount > 0
            ? round4(totalEdits / run.extractedFieldCount)
            : null,
        accuracyRate,
        isAnomaly: flags.length > 0,
        anomalyFlags: flags,
        createdAt: run.createdAt.toISOString(),
        completedAt: run.completedAt ? run.completedAt.toISOString() : null,
      };
    }
  );

  const visibleRows = query.anomaliesOnly
    ? enrichedRows.filter((r) => r.isAnomaly)
    : enrichedRows;

  // Query field hotspots matching the filtered patient/run scope
  const runIds = visibleRows.map((r) => r.runId);
  const submissionIds = visibleRows
    .map((r) => r.submissionId)
    .filter((id): id is string => Boolean(id));

  const editConditions: SQL[] = [];
  if (dateFrom) editConditions.push(gte(aiFieldEdits.createdAt, dateFrom));
  if (dateTo) editConditions.push(lte(aiFieldEdits.createdAt, dateTo));
  if (query.patientId) {
    editConditions.push(eq(aiFieldEdits.patientProfileId, query.patientId));
  }
  if (runIds.length > 0 || submissionIds.length > 0) {
    const scopeParts: SQL[] = [];
    if (runIds.length > 0) scopeParts.push(inArray(aiFieldEdits.runId, runIds));
    if (submissionIds.length > 0) {
      scopeParts.push(inArray(aiFieldEdits.submissionId, submissionIds));
    }
    if (scopeParts.length > 0) {
      editConditions.push(
        scopeParts.length === 1 ? scopeParts[0] : (or(...scopeParts) as SQL)
      );
    }
  } else if (
    query.engine !== "all" ||
    query.model !== "all" ||
    query.studyId ||
    query.anomaliesOnly
  ) {
    // Filtered runs is empty -> no matching field edits
    editConditions.push(sql`1 = 0`);
  }

  const editRows = await db
    .select({
      fieldCode: aiFieldEdits.fieldCode,
      fieldSection: aiFieldEdits.fieldSection,
      editKind: aiFieldEdits.editKind,
      aiConfidence: aiFieldEdits.aiConfidence,
    })
    .from(aiFieldEdits)
    .where(editConditions.length > 0 ? and(...editConditions) : undefined);

  const hotspotMap = new Map<
    string,
    {
      fieldCode: string;
      fieldSection: string;
      editCount: number;
      correctedCount: number;
      manualEntryCount: number;
      manualCrfCount: number;
      overriddenCount: number;
      confidences: number[];
    }
  >();

  for (const e of editRows) {
    const key = `${e.fieldSection}::${e.fieldCode}`;
    const entry = hotspotMap.get(key) ?? {
      fieldCode: e.fieldCode,
      fieldSection: e.fieldSection,
      editCount: 0,
      correctedCount: 0,
      manualEntryCount: 0,
      manualCrfCount: 0,
      overriddenCount: 0,
      confidences: [],
    };
    entry.editCount += 1;
    if (e.editKind === "corrected") entry.correctedCount += 1;
    else if (e.editKind === "manual_entry") entry.manualEntryCount += 1;
    else if (e.editKind === "manual_crf") entry.manualCrfCount += 1;
    else if (e.editKind === "overridden") entry.overriddenCount += 1;
    if (typeof e.aiConfidence === "number" && Number.isFinite(e.aiConfidence)) {
      entry.confidences.push(e.aiConfidence);
    }
    hotspotMap.set(key, entry);
  }

  const fieldHotspots: FieldHotspot[] = Array.from(hotspotMap.values())
    .sort((a, b) => b.editCount - a.editCount || a.fieldCode.localeCompare(b.fieldCode))
    .slice(0, 15)
    .map((h) => ({
      fieldCode: h.fieldCode,
      fieldSection: h.fieldSection,
      editCount: h.editCount,
      correctedCount: h.correctedCount,
      manualEntryCount: h.manualEntryCount,
      manualCrfCount: h.manualCrfCount,
      overriddenCount: h.overriddenCount,
      avgConfidence: h.confidences.length
        ? round2(
            h.confidences.reduce((s, v) => s + v, 0) / h.confidences.length
          )
        : null,
    }));

  // Aggregate KPIs across visibleRows
  const reviewedTotal = visibleRows.reduce((s, r) => s + r.reviewedFieldCount, 0);
  const unchangedTotal = visibleRows.reduce((s, r) => s + r.unchangedFieldCount, 0);
  const editedTotal = visibleRows.reduce((s, r) => s + r.editedFieldCount, 0);
  const manualTotal = visibleRows.reduce((s, r) => s + r.manualEntryCount, 0);
  const errorsTotal = Math.max(0, reviewedTotal - unchangedTotal);
  const accuracyWilson95 = wilsonScoreInterval(unchangedTotal, reviewedTotal);
  const clopperPearsonErrorUpper95 = clopperPearsonErrorUpper(
    errorsTotal,
    reviewedTotal
  );

  const stpEligible = visibleRows.filter((r) => r.reviewedFieldCount > 0);
  const stpCount = stpEligible.filter((r) => r.totalEdits === 0).length;
  const stpRate =
    stpEligible.length > 0 ? round4(stpCount / stpEligible.length) : null;

  const ocrAgreeTotal = visibleRows.reduce((s, r) => s + r.ocrAgreementCount, 0);
  const ocrDisagreeTotal = visibleRows.reduce(
    (s, r) => s + r.ocrDisagreementCount,
    0
  );
  const ocrAgreementRate =
    ocrAgreeTotal + ocrDisagreeTotal > 0
      ? round4(ocrAgreeTotal / (ocrAgreeTotal + ocrDisagreeTotal))
      : null;

  const extractedTotal = visibleRows.reduce(
    (s, r) => s + r.extractedFieldCount,
    0
  );
  const autoReviewTotal = visibleRows.reduce(
    (s, r) => s + r.autoReviewEligibleCount,
    0
  );
  const autoReviewEligibilityRate =
    extractedTotal > 0 ? round4(autoReviewTotal / extractedTotal) : null;

  const editDist = computeDistribution(visibleRows.map((r) => r.totalEdits));
  const stageLatencies = {
    ocr: computeDistribution(visibleRows.map((r) => r.ocrDurationMs)),
    deid: computeDistribution(visibleRows.map((r) => r.deidDurationMs)),
    aiExtraction: computeDistribution(
      visibleRows.map((r) => r.aiExtractionDurationMs)
    ),
    total: computeDistribution(visibleRows.map((r) => r.totalDurationMs)),
  };

  // Engine / Model breakdown
  const modelGroups = new Map<string, PatientAiPerformanceRow[]>();
  for (const row of visibleRows) {
    const model = row.modelName || "default";
    const key = `${row.engine}::${model}`;
    const list = modelGroups.get(key) ?? [];
    list.push(row);
    modelGroups.set(key, list);
  }
  const modelComparison: EngineModelComparison[] = Array.from(
    modelGroups.entries()
  )
    .map(([key, items]) => {
      const [engine, modelName] = key.split("::");
      const rev = items.reduce((s, r) => s + r.reviewedFieldCount, 0);
      const unch = items.reduce((s, r) => s + r.unchangedFieldCount, 0);
      const ocrDist = computeDistribution(items.map((r) => r.ocrDurationMs));
      const deidDist = computeDistribution(items.map((r) => r.deidDurationMs));
      const aiDist = computeDistribution(
        items.map((r) => r.aiExtractionDurationMs)
      );
      const totalDist = computeDistribution(items.map((r) => r.totalDurationMs));
      const agree = items.reduce((s, r) => s + r.ocrAgreementCount, 0);
      const disagree = items.reduce((s, r) => s + r.ocrDisagreementCount, 0);
      const totalEdits = items.reduce((s, r) => s + r.totalEdits, 0);
      return {
        engine,
        modelName,
        runCount: items.length,
        completedCount: items.filter((r) => r.status === "completed").length,
        failedCount: items.filter((r) => r.status === "failed").length,
        accuracyRate: computeAccuracyRate(unch, rev),
        wilson95: wilsonScoreInterval(unch, rev),
        p50TotalDurationMs: totalDist.p50,
        p95TotalDurationMs: totalDist.p95,
        avgOcrDurationMs: ocrDist.mean,
        avgDeidDurationMs: deidDist.mean,
        avgAiExtractionDurationMs: aiDist.mean,
        avgEditsPerRun: items.length > 0 ? round2(totalEdits / items.length) : null,
        ocrAgreementRate:
          agree + disagree > 0 ? round4(agree / (agree + disagree)) : null,
      };
    })
    .sort((a, b) => b.runCount - a.runCount);

  const uniquePatients = new Set(
    visibleRows.map((r) => r.patientProfileId ?? r.studyId)
  ).size;
  const anomalies = visibleRows.filter((r) => r.isAnomaly);

  const totalItems = visibleRows.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / query.pageSize));
  const safePage = Math.min(Math.max(1, query.page), totalPages);
  const start = (safePage - 1) * query.pageSize;
  const pagedPatients =
    query.format === "csv"
      ? visibleRows
      : visibleRows.slice(start, start + query.pageSize);

  return {
    generatedAt: new Date().toISOString(),
    pythonSync,
    filters: {
      dateFrom: query.dateFrom,
      dateTo: query.dateTo,
      engine: query.engine,
      model: query.model,
      patientId: query.patientId,
      studyId: query.studyId,
      anomaliesOnly: query.anomaliesOnly,
    },
    kpis: {
      totalRuns: visibleRows.length,
      completedRuns: visibleRows.filter((r) => r.status === "completed").length,
      failedRuns: visibleRows.filter((r) => r.status === "failed").length,
      uniquePatients,
      reviewedFieldTotal: reviewedTotal,
      unchangedFieldTotal: unchangedTotal,
      editedFieldTotal: editedTotal,
      manualEntryTotal: manualTotal,
      accuracyRate: accuracyWilson95.rate,
      accuracyWilson95,
      clopperPearsonErrorUpper95,
      stpRate,
      stpCount,
      stpDenominator: stpEligible.length,
      ocrAgreementRate,
      autoReviewEligibilityRate,
      medianEditsPerPatient: editDist.p50,
      iqrEditsPerPatient: editDist.iqr,
      p90EditsPerPatient: editDist.p90,
      medianTotalDurationMs: stageLatencies.total.p50,
      p95TotalDurationMs: stageLatencies.total.p95,
      anomalyCount: anomalies.length,
      deidBlockedTotal: visibleRows.reduce((s, r) => s + r.deidBlockedCount, 0),
      deidHeldTotal: visibleRows.reduce((s, r) => s + r.deidHeldCount, 0),
    },
    stageLatencies,
    thresholds: {
      latencyTukeyUpperMs,
      editsTukeyUpper,
      latencySlaMs: SLA_TOTAL_DURATION_MS,
      lowAccuracyThreshold: LOW_ACCURACY_THRESHOLD,
    },
    editHistogram: buildEditHistogram(visibleRows.map((r) => r.totalEdits)),
    fieldHotspots,
    trends: {
      daily: buildTrendBuckets(visibleRows, "daily"),
      weekly: buildTrendBuckets(visibleRows, "weekly"),
    },
    modelComparison,
    anomalies,
    patients: pagedPatients,
    availableEngines,
    availableModels,
    pagination: {
      page: safePage,
      pageSize: query.pageSize,
      totalItems,
      totalPages,
      hasPreviousPage: safePage > 1,
      hasNextPage: safePage < totalPages,
    },
  };
}

export function aiPerformanceToCsv(rows: readonly PatientAiPerformanceRow[]): string {
  const header = [
    "StudyId",
    "PatientProfileId",
    "RunId",
    "PipelineIntakeId",
    "Engine",
    "ModelName",
    "Status",
    "DocumentCount",
    "OcrDurationMs",
    "DeidDurationMs",
    "AiExtractionDurationMs",
    "TotalDurationMs",
    "DeidBlockedCount",
    "DeidHeldCount",
    "ExtractedFieldCount",
    "ReviewedFieldCount",
    "UnchangedFieldCount",
    "EditedFieldCount",
    "ManualEntryCount",
    "TotalEdits",
    "AccuracyRate",
    "IsAnomaly",
    "AnomalyFlags",
    "CreatedAt",
    "CompletedAt",
  ]
    .map(sanitizeCsvCell)
    .join(",");

  const body = rows.map((r) =>
    [
      r.studyId,
      r.patientProfileId ?? "",
      r.runId,
      r.pipelineIntakeId ?? "",
      r.engine,
      r.modelName ?? "",
      r.status,
      r.documentCount,
      r.ocrDurationMs ?? "",
      r.deidDurationMs ?? "",
      r.aiExtractionDurationMs ?? "",
      r.totalDurationMs ?? "",
      r.deidBlockedCount,
      r.deidHeldCount,
      r.extractedFieldCount,
      r.reviewedFieldCount,
      r.unchangedFieldCount,
      r.editedFieldCount,
      r.manualEntryCount,
      r.totalEdits,
      r.accuracyRate ?? "",
      r.isAnomaly ? "YES" : "NO",
      r.anomalyFlags.join(";"),
      r.createdAt,
      r.completedAt ?? "",
    ]
      .map(sanitizeCsvCell)
      .join(",")
  );

  return [header, ...body].join("\r\n");
}

export interface PatientAiPerformanceDeepDive {
  patientProfileId: string;
  studyId: string;
  summary: {
    runCount: number;
    completedRuns: number;
    failedRuns: number;
    reviewedFieldTotal: number;
    unchangedFieldTotal: number;
    editedFieldTotal: number;
    manualEntryTotal: number;
    totalEdits: number;
    accuracyRate: number | null;
    accuracyWilson95: WilsonInterval;
    avgOcrDurationMs: number | null;
    avgDeidDurationMs: number | null;
    avgAiExtractionDurationMs: number | null;
    avgTotalDurationMs: number | null;
  };
  runs: PatientAiPerformanceRow[];
  fieldEdits: Array<{
    id: string;
    runId: string | null;
    submissionId: string;
    fieldCode: string;
    fieldSection: string;
    editSource: string;
    editKind: string;
    aiConfidence: number | null;
    createdAt: string;
  }>;
  fieldHotspots: FieldHotspot[];
  auditLogs: Array<{
    id: string;
    action: string;
    actorRole: string | null;
    targetType: string;
    targetId: string | null;
    studyId: string | null;
    metadata: Record<string, unknown>;
    createdAt: string;
  }>;
}

export async function queryPatientAiPerformanceDetail(
  patientId: string,
  db: DatabaseClient = getDb()
): Promise<PatientAiPerformanceDeepDive> {
  if (!UUID_RE.test(patientId)) {
    throw new AdminError(400, "Invalid patient profile identifier.");
  }

  const [profile] = await db
    .select({
      id: patientProfiles.id,
      studyIdEncrypted: patientProfiles.studyIdEncrypted,
    })
    .from(patientProfiles)
    .where(eq(patientProfiles.id, patientId))
    .limit(1);

  if (!profile) {
    throw new AdminError(404, "Patient profile not found.");
  }

  const studyId =
    safeDecryptStudyId(profile.studyIdEncrypted, profile.id) ?? "UNKNOWN";

  const perf = await queryAdminAiPerformance(
    { patientId, page: 1, pageSize: 100 },
    { db }
  );

  const editRows = await db
    .select()
    .from(aiFieldEdits)
    .where(eq(aiFieldEdits.patientProfileId, patientId))
    .orderBy(desc(aiFieldEdits.createdAt))
    .limit(250);

  const submissionRows = await db
    .select({ id: crfSubmissions.id })
    .from(crfSubmissions)
    .where(eq(crfSubmissions.patientProfileId, patientId));
  const subIds = submissionRows.map((s) => s.id);

  const auditScope: SQL[] = [eq(auditLogs.patientProfileId, patientId)];
  if (studyId && studyId !== "UNKNOWN") {
    auditScope.push(eq(auditLogs.studyId, studyId));
  }
  if (subIds.length > 0) {
    auditScope.push(
      and(
        eq(auditLogs.targetType, "crf_submission"),
        inArray(auditLogs.targetId, subIds)
      ) as SQL
    );
  }

  const logRows = await db
    .select({
      id: auditLogs.id,
      action: auditLogs.action,
      actorRole: auditLogs.actorRole,
      targetType: auditLogs.targetType,
      targetId: auditLogs.targetId,
      studyId: auditLogs.studyId,
      metadataJson: auditLogs.metadataJson,
      createdAt: auditLogs.createdAt,
    })
    .from(auditLogs)
    .where(or(...auditScope))
    .orderBy(desc(auditLogs.createdAt))
    .limit(200);

  const ocrDist = computeDistribution(perf.patients.map((r) => r.ocrDurationMs));
  const deidDist = computeDistribution(perf.patients.map((r) => r.deidDurationMs));
  const aiDist = computeDistribution(
    perf.patients.map((r) => r.aiExtractionDurationMs)
  );
  const totalDist = computeDistribution(
    perf.patients.map((r) => r.totalDurationMs)
  );

  return {
    patientProfileId: profile.id,
    studyId,
    summary: {
      runCount: perf.kpis.totalRuns,
      completedRuns: perf.kpis.completedRuns,
      failedRuns: perf.kpis.failedRuns,
      reviewedFieldTotal: perf.kpis.reviewedFieldTotal,
      unchangedFieldTotal: perf.kpis.unchangedFieldTotal,
      editedFieldTotal: perf.kpis.editedFieldTotal,
      manualEntryTotal: perf.kpis.manualEntryTotal,
      totalEdits: perf.kpis.editedFieldTotal + perf.kpis.manualEntryTotal,
      accuracyRate: perf.kpis.accuracyRate,
      accuracyWilson95: perf.kpis.accuracyWilson95,
      avgOcrDurationMs: ocrDist.mean,
      avgDeidDurationMs: deidDist.mean,
      avgAiExtractionDurationMs: aiDist.mean,
      avgTotalDurationMs: totalDist.mean,
    },
    runs: perf.patients,
    fieldEdits: editRows.map((e) => ({
      id: e.id,
      runId: e.runId,
      submissionId: e.submissionId,
      fieldCode: e.fieldCode,
      fieldSection: e.fieldSection,
      editSource: e.editSource,
      editKind: e.editKind,
      aiConfidence: e.aiConfidence,
      createdAt: e.createdAt.toISOString(),
    })),
    fieldHotspots: perf.fieldHotspots,
    auditLogs: logRows.map((l) => ({
      id: l.id,
      action: l.action,
      actorRole: l.actorRole,
      targetType: l.targetType,
      targetId: l.targetId,
      studyId: l.studyId ?? studyId,
      metadata: l.metadataJson ?? {},
      createdAt: l.createdAt.toISOString(),
    })),
  };
}

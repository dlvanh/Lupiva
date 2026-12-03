/**
 * Sends a patient's stored images to the Python OCR/CRF backend.
 *
 * Runs on the Next.js server only. For each image the backend proposes the
 * region to send and the identifiers to mask; an image goes to the API only
 * when that proposal is automatic (the backend's own rule). If any image needs
 * a person to review the masking, the whole submission is held for a
 * specialist and nothing is sent. Filenames sent to the backend are document
 * ids, never the patient's original filename.
 */
import { and, eq } from "drizzle-orm";
import { getDb, type DatabaseClient } from "@/db";
import {
  crfSubmissions,
  patientProfiles,
  uploadedDocuments,
  type PipelineStatus,
} from "@/db/schema";
import {
  safeDecryptStudyId,
  upsertAiPipelineRun,
  type PythonAiPerformanceResponse,
} from "@/lib/aiTelemetry";
import { writeAuditLog } from "@/lib/audit";
import { readDocumentBytes } from "@/lib/documentVault";
import { callPipeline } from "@/lib/pipeline";

export type PipelineBody = { json?: Record<string, unknown>; raw?: ArrayBuffer };
export type PipelineCall = (
  method: "GET" | "POST",
  path: string,
  query?: Record<string, string>,
  body?: PipelineBody,
) => Promise<Record<string, unknown>>;

export class PipelineCallError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Backend writes are recorded under the portal, not the patient's name. */
const PORTAL_ACTOR = { name: "Cổng bệnh nhân", role: "patient" as const };

export const defaultPipelineCall: PipelineCall = async (method, path, query = {}, body) => {
  const response = await callPipeline(method, path, new URLSearchParams(query), body ?? null, PORTAL_ACTOR);
  const text = new TextDecoder().decode(response.body);
  const data = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
  if (response.status >= 400) {
    throw new PipelineCallError(String(data.error ?? `HTTP ${response.status}`), response.status);
  }
  return data;
};

export interface IntakeImage {
  fileId: string;
  mime: string;
  sha256: string;
  bytes: Buffer;
}

export interface PlanOptions {
  pollMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const EXTENSION: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/tiff": "tif",
  "image/bmp": "bmp",
};

function raw(bytes: Buffer): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export interface AutomaticPlansMetricsResult {
  plans: Record<string, unknown>[] | null;
  deidDurationMs: number;
  deidHeldCount: number;
}

export async function automaticPlansWithMetrics(
  images: IntakeImage[],
  call: PipelineCall,
  { pollMs = 3000, timeoutMs = 10 * 60 * 1000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }: PlanOptions = {},
): Promise<AutomaticPlansMetricsResult> {
  const wallStart = Date.now();
  const jobs = [];
  for (const image of images) {
    jobs.push(await call("POST", "/api/privacy-proposals", { sha256: image.sha256 }, { raw: raw(image.bytes) }));
  }
  const deadline = Date.now() + timeoutMs;
  const plans: Record<string, unknown>[] = [];
  let heldCount = 0;
  let proposalMsSum = 0;
  let hasProposalMs = false;
  for (let job of jobs) {
    while (job.status === "queued" || job.status === "processing") {
      if (Date.now() > deadline) throw new Error("Privacy proposals did not finish in time.");
      await sleep(pollMs);
      job = await call("GET", "/api/privacy-proposals", { job_id: String(job.job_id) });
    }
    if (typeof job.duration_ms === "number" && Number.isFinite(job.duration_ms)) {
      proposalMsSum += job.duration_ms;
      hasProposalMs = true;
    }
    const plan = job.status === "completed" ? (job.automatic_plan as Record<string, unknown> | null) : null;
    if (!plan) heldCount += 1;
    else plans.push(plan);
  }
  const wallMs = Math.max(0, Date.now() - wallStart);
  const deidDurationMs = hasProposalMs ? Math.max(wallMs, Math.round(proposalMsSum)) : wallMs;
  return {
    plans: heldCount > 0 ? null : plans,
    deidDurationMs,
    deidHeldCount: heldCount,
  };
}

/**
 * The automatic privacy plan for every image, or null when any image needs a
 * person to review what would be sent.
 */
export async function automaticPlans(
  images: IntakeImage[],
  call: PipelineCall,
  options: PlanOptions = {},
): Promise<Record<string, unknown>[] | null> {
  const { plans } = await automaticPlansWithMetrics(images, call, options);
  return plans;
}

export type SendResult =
  | { status: "privacy_review" }
  | { status: "processing"; intakeId: string };

export type SendWithMetricsResult =
  | { status: "privacy_review"; deidDurationMs: number; deidHeldCount: number }
  | { status: "processing"; intakeId: string; deidDurationMs: number; deidHeldCount: number };

export async function sendToPipelineWithMetrics(
  submissionId: string,
  images: IntakeImage[],
  call: PipelineCall,
  options: PlanOptions & { engine?: string } = {},
): Promise<SendWithMetricsResult> {
  const { plans, deidDurationMs, deidHeldCount } = await automaticPlansWithMetrics(images, call, options);
  if (!plans) return { status: "privacy_review", deidDurationMs, deidHeldCount };
  if (plans.every((plan) => plan.skip === true)) {
    throw new Error("Không có ảnh nào chứa kết quả để trích xuất.");
  }
  const created = await call("POST", "/api/intakes", {}, {
    json: {
      // Retrying the same submission reuses the same backend intake.
      request_id: `next-${submissionId}`,
      file_count: images.length,
      same_patient: true,
      engine: options.engine ?? process.env.PIPELINE_ENGINE ?? "gemini",
      privacy: plans,
    },
  });
  const job = (created.job ?? {}) as { job_id?: string; status?: string };
  const jobId = String(job.job_id ?? "");
  if (!jobId) throw new Error("Backend did not return an intake id.");
  // A retry reuses the same request_id, so the backend hands back the intake
  // that failed; it only starts that one again when asked to retry.
  const retry = created.status === "already_created" && job.status === "failed";
  for (const image of images) {
    const name = `${image.fileId}.${EXTENSION[image.mime] ?? "img"}`;
    await call("POST", "/api/intakes/image", { job_id: jobId, file_id: image.fileId, name }, { raw: raw(image.bytes) });
  }
  await call("POST", "/api/intakes/start", {}, { json: { job_id: jobId, retry } });
  return { status: "processing", intakeId: jobId, deidDurationMs, deidHeldCount };
}

export async function sendToPipeline(
  submissionId: string,
  images: IntakeImage[],
  call: PipelineCall,
  options: PlanOptions & { engine?: string } = {},
): Promise<SendResult> {
  const res = await sendToPipelineWithMetrics(submissionId, images, call, options);
  return res.status === "privacy_review"
    ? { status: "privacy_review" }
    : { status: "processing", intakeId: res.intakeId };
}

/** Coarse status from a backend intake job. */
export function intakeStatus(jobStatus: unknown): PipelineStatus {
  if (jobStatus === "completed") return "completed";
  if (jobStatus === "failed" || jobStatus === "needs_attention") return "failed";
  return "processing";
}

/**
 * Claim a submission that has not been sent and send its stored images.
 * Safe to call twice: only one caller wins the claim.
 */
export async function startSubmissionPipeline(
  submissionId: string,
  { db = getDb(), call = defaultPipelineCall, ...options }: { db?: DatabaseClient; call?: PipelineCall } & PlanOptions = {},
): Promise<PipelineStatus> {
  const claimed = await db
    .update(crfSubmissions)
    .set({ pipelineStatus: "privacy_check", pipelineError: null })
    .where(and(eq(crfSubmissions.id, submissionId), eq(crfSubmissions.pipelineStatus, "none")))
    .returning({ id: crfSubmissions.id });
  if (!claimed.length) return "none";

  const finish = async (pipelineStatus: PipelineStatus, extra: { pipelineIntakeId?: string; pipelineError?: string } = {}) => {
    await db.update(crfSubmissions).set({ pipelineStatus, ...extra }).where(eq(crfSubmissions.id, submissionId));
    return pipelineStatus;
  };

  const engine = process.env.PIPELINE_ENGINE?.trim() || "gemini";
  const startedAt = new Date();
  let patientProfileId: string | null = null;
  let studyId: string | null = null;
  try {
    const [subMeta] = await db
      .select({
        profileId: patientProfiles.id,
        studyIdEncrypted: patientProfiles.studyIdEncrypted,
      })
      .from(crfSubmissions)
      .innerJoin(patientProfiles, eq(crfSubmissions.patientProfileId, patientProfiles.id))
      .where(eq(crfSubmissions.id, submissionId))
      .limit(1);
    if (subMeta) {
      patientProfileId = subMeta.profileId;
      studyId = safeDecryptStudyId(subMeta.studyIdEncrypted, subMeta.profileId);
    }
  } catch {
    // Non-fatal; run record can still be created.
  }

  try {
    const documents = await db
      .select()
      .from(uploadedDocuments)
      .where(and(eq(uploadedDocuments.submissionId, submissionId), eq(uploadedDocuments.storageProvider, "local")))
      .orderBy(uploadedDocuments.position, uploadedDocuments.createdAt);
    if (!documents.length) return await finish("none");
    const images: IntakeImage[] = [];
    for (const document of documents) {
      images.push({
        fileId: document.id,
        mime: document.mimeType,
        sha256: document.sha256 ?? "",
        bytes: await readDocumentBytes(document),
      });
    }
    const result = await sendToPipelineWithMetrics(submissionId, images, call, options);
    if (result.status === "privacy_review") {
      await upsertAiPipelineRun(
        {
          submissionId,
          patientProfileId,
          studyId,
          engine,
          status: "privacy_review",
          documentCount: images.length,
          deidDurationMs: result.deidDurationMs ?? null,
          deidHeldCount: result.deidHeldCount ?? 1,
          startedAt,
        },
        db,
      );
      return await finish("privacy_review");
    }
    await upsertAiPipelineRun(
      {
        submissionId,
        patientProfileId,
        studyId,
        pipelineIntakeId: result.intakeId,
        engine,
        status: "processing",
        documentCount: images.length,
        deidDurationMs: result.deidDurationMs ?? null,
        deidHeldCount: result.deidHeldCount ?? 0,
        startedAt,
      },
      db,
    );
    return await finish("processing", { pipelineIntakeId: result.intakeId });
  } catch (error) {
    await upsertAiPipelineRun(
      {
        submissionId,
        patientProfileId,
        studyId,
        engine,
        status: "failed",
        startedAt,
        completedAt: new Date(),
      },
      db,
    ).catch(() => {});
    return await finish("failed", { pipelineError: String((error as Error).message ?? error).slice(0, 500) });
  }
}

/** Update every submission still processing from the backend intake list. */
export async function refreshPipelineStatuses({
  db = getDb(),
  call = defaultPipelineCall,
}: { db?: DatabaseClient; call?: PipelineCall } = {}): Promise<number> {
  const pending = await db
    .select({
      id: crfSubmissions.id,
      intakeId: crfSubmissions.pipelineIntakeId,
      patientProfileId: crfSubmissions.patientProfileId,
      studyIdEncrypted: patientProfiles.studyIdEncrypted,
    })
    .from(crfSubmissions)
    .innerJoin(patientProfiles, eq(crfSubmissions.patientProfileId, patientProfiles.id))
    .where(eq(crfSubmissions.pipelineStatus, "processing"));
  if (!pending.length) return 0;
  const listing = await call("GET", "/api/intakes");
  const jobs = new Map(
    ((listing.jobs as {
      job_id: string;
      status: string;
      error?: string | null;
      case_id?: string | null;
      engine?: string | null;
      ocr_duration_ms?: number | null;
      deid_duration_ms?: number | null;
      ai_extraction_duration_ms?: number | null;
      total_duration_ms?: number | null;
      observations?: number;
    }[] | undefined) ?? []).map((job) => [job.job_id, job]),
  );

  let metricsResponse: PythonAiPerformanceResponse | null = null;
  try {
    const rawMetrics = await call("GET", "/api/metrics/ai-performance");
    if (rawMetrics && Array.isArray(rawMetrics.intakes)) {
      metricsResponse = rawMetrics as unknown as PythonAiPerformanceResponse;
    }
  } catch {
    // Gracefully handle offline or legacy Python backend without /api/metrics/ai-performance.
  }

  const intakeMetricsByJob = new Map(
    (metricsResponse?.intakes ?? []).map((item) => [item.job_id, item]),
  );
  const caseMetricsById = new Map(
    (metricsResponse?.cases ?? []).map((item) => [item.case_id, item]),
  );

  let changed = 0;
  for (const row of pending) {
    const job = row.intakeId ? jobs.get(row.intakeId) : undefined;
    if (!job) continue;
    const next = intakeStatus(job.status);
    if (next === "processing") continue;
    await db
      .update(crfSubmissions)
      .set({ pipelineStatus: next, pipelineError: next === "failed" ? String(job.error ?? job.status).slice(0, 500) : null })
      .where(eq(crfSubmissions.id, row.id));

    const intakeMetric = intakeMetricsByJob.get(job.job_id);
    const caseId = job.case_id ?? intakeMetric?.case_id ?? null;
    const caseMetric = caseId ? caseMetricsById.get(caseId) : undefined;
    const studyId = safeDecryptStudyId(row.studyIdEncrypted, row.patientProfileId);
    const agreement = intakeMetric?.ocr_agreement;
    const obsMetrics = caseMetric?.observation_metrics;
    const reviewedObs = obsMetrics
      ? obsMetrics.accepted_unchanged + obsMetrics.corrected + obsMetrics.rejected
      : 0;

    const runId = await upsertAiPipelineRun(
      {
        submissionId: row.id,
        patientProfileId: row.patientProfileId,
        studyId,
        pipelineIntakeId: job.job_id,
        pipelineCaseId: caseId,
        engine: intakeMetric?.engine ?? job.engine ?? (process.env.PIPELINE_ENGINE?.trim() || "gemini"),
        modelName: intakeMetric?.model ?? caseMetric?.latest_model ?? null,
        status: next === "completed" ? "completed" : "failed",
        documentCount: intakeMetric?.uploaded_files ?? intakeMetric?.expected_files,
        ocrDurationMs: intakeMetric?.ocr_duration_ms ?? job.ocr_duration_ms ?? null,
        deidDurationMs: intakeMetric?.deid_duration_ms ?? job.deid_duration_ms ?? undefined,
        aiExtractionDurationMs: intakeMetric?.ai_extraction_duration_ms ?? job.ai_extraction_duration_ms ?? null,
        totalDurationMs: intakeMetric?.total_duration_ms ?? job.total_duration_ms ?? null,
        deidBlockedCount: intakeMetric?.deid_blocked_count ?? 0,
        extractedFieldCount: intakeMetric?.observations ?? job.observations ?? obsMetrics?.total ?? 0,
        ocrAgreementCount: Number(agreement?.match ?? 0),
        ocrDisagreementCount: Math.max(
          Number(agreement?.mismatch ?? 0),
          Number(agreement?.disagreements ?? 0),
        ),
        reviewedFieldCount: reviewedObs,
        unchangedFieldCount: obsMetrics?.accepted_unchanged ?? 0,
        editedFieldCount: obsMetrics?.corrected ?? 0,
        completedAt: new Date(),
      },
      db,
    );

    await writeAuditLog(
      {
        actorRole: "system",
        action: "ai_performance.pipeline_run_recorded",
        targetType: "ai_pipeline_run",
        targetId: runId,
        patientProfileId: row.patientProfileId,
        studyId,
        metadata: {
          submissionId: row.id,
          pipelineIntakeId: job.job_id,
          pipelineCaseId: caseId,
          status: next,
          engine: intakeMetric?.engine ?? job.engine ?? null,
          modelName: intakeMetric?.model ?? caseMetric?.latest_model ?? null,
          ocrDurationMs: intakeMetric?.ocr_duration_ms ?? job.ocr_duration_ms ?? null,
          deidDurationMs: intakeMetric?.deid_duration_ms ?? job.deid_duration_ms ?? null,
          aiExtractionDurationMs: intakeMetric?.ai_extraction_duration_ms ?? job.ai_extraction_duration_ms ?? null,
          totalDurationMs: intakeMetric?.total_duration_ms ?? job.total_duration_ms ?? null,
        },
      },
      db,
    );

    changed += 1;
  }
  return changed;
}

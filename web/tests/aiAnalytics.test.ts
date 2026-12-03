import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { eq } from "drizzle-orm";

interface StoredCookie {
  value: string;
  options: Record<string, unknown>;
}

const mockState = vi.hoisted(() => ({
  cookieJar: new Map<string, StoredCookie>(),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const entry = mockState.cookieJar.get(name);
      return entry ? { name, value: entry.value } : undefined;
    },
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      mockState.cookieJar.set(name, { value, options });
    },
    delete: (name: string) => {
      mockState.cookieJar.delete(name);
    },
  }),
  headers: async () => new Headers(),
}));

import { NextRequest } from "next/server";
import {
  aiFieldEdits,
  aiPipelineRuns,
  uploadedDocuments,
  users,
} from "@/db/schema";
import { seedDatabase } from "@/db/seed";
import { createSession, setSessionCookie, type AuthenticatedUserDTO } from "@/lib/auth";
import { SESSION_COOKIE_NAME } from "@/lib/constants";
import {
  aiPerformanceToCsv,
  buildEditHistogram,
  clopperPearsonErrorUpper,
  computeDistribution,
  queryAdminAiPerformance,
  tukeyUpperFence,
  wilsonScoreInterval,
  type AdminAiPerformanceResult,
  type PatientAiPerformanceDeepDive,
} from "@/lib/aiAnalytics";
import { recordCrfApprovalMetrics, upsertAiPipelineRun } from "@/lib/aiTelemetry";
import { allowedPipelineCall, callPipeline } from "@/lib/pipeline";
import {
  refreshPipelineStatuses,
  startSubmissionPipeline,
  type PipelineCall,
} from "@/lib/intakeOrchestrator";
import { createPatientSubmission, updateSubmissionRecord } from "@/lib/submissionsService";
import { storeSubmissionImage } from "@/lib/submissionUploads";
import { GET as aiPerformanceGet } from "@/app/api/admin/ai-performance/route";
import { GET as patientAiPerformanceGet } from "@/app/api/admin/ai-performance/patients/[patientId]/route";
import { GET as adminAuditGet } from "@/app/api/admin/audit-logs/route";
import { type AdminAuditResult } from "@/lib/adminService";
import { createTestDatabase, type TestDatabaseHandle } from "./helpers/pgliteTestDb";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("synthetic-ai-analytics-image"),
]);

function buildGetRequest(urlPath: string): NextRequest {
  return new NextRequest(new URL(urlPath, "http://localhost:3000"), {
    method: "GET",
  });
}

describe("AI Performance Statistical Engine & Admin Analytics", () => {
  let testDb: TestDatabaseHandle;
  const uploadDir = mkdtempSync(path.join(tmpdir(), "lupiva-ai-analytics-"));

  beforeAll(async () => {
    process.env.UPLOAD_DIR = uploadDir;
    testDb = await createTestDatabase();
  });

  beforeEach(async () => {
    mockState.cookieJar.clear();
    await testDb.resetTables();
    await seedDatabase(testDb.db, { includeAdmin: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await testDb.close();
  });

  async function signInAs(role: "admin" | "specialist" | "patient"): Promise<AuthenticatedUserDTO> {
    const [row] = await testDb.db
      .select()
      .from(users)
      .where(eq(users.role, role));
    const session = await createSession(
      row.id,
      { ipAddress: "127.0.0.1", userAgent: "vitest" },
      testDb.db
    );
    await setSessionCookie(session.rawToken, session.expiresAt);
    mockState.cookieJar.set(SESSION_COOKIE_NAME, {
      value: session.rawToken,
      options: {},
    });
    return {
      id: row.id,
      name: `Test ${role}`,
      email: `${role}@example.test`,
      role,
      title: role,
      departmentOrRegistryId: "DEPT-1",
      badgeText: role,
      consentSigned: true,
      consentSignedAt: null,
    };
  }

  it("computes exact percentiles, Wilson 95% CI, Clopper-Pearson upper bound, Tukey fence, and histogram", () => {
    const dist = computeDistribution([100, 200, 300, 400, 1000, null, undefined]);
    expect(dist.count).toBe(5);
    expect(dist.min).toBe(100);
    expect(dist.max).toBe(1000);
    expect(dist.p50).toBe(300);
    expect(dist.q1).toBe(200);
    expect(dist.q3).toBe(400);
    expect(dist.iqr).toBe(200);
    expect(dist.p90).toBe(760);
    expect(dist.p95).toBe(880);
    expect(dist.p99).toBe(976);
    expect(dist.mean).toBe(400);
    expect(dist.stddev).toBeCloseTo(353.55, 1);

    const empty = computeDistribution([]);
    expect(empty.count).toBe(0);
    expect(empty.p50).toBeNull();

    const wilson = wilsonScoreInterval(18, 20);
    expect(wilson.rate).toBe(0.9);
    expect(wilson.lower).toBeGreaterThan(0.68);
    expect(wilson.upper).toBeLessThan(0.98);
    expect(wilsonScoreInterval(0, 0)).toEqual({ rate: null, lower: null, upper: null });

    expect(clopperPearsonErrorUpper(0, 20)).toBeCloseTo(0.1391, 3);
    expect(clopperPearsonErrorUpper(2, 20)).toBeCloseTo(0.2826, 3);
    expect(clopperPearsonErrorUpper(0, 0)).toBe(1);

    // Q1=200, Q3=400, IQR=200 -> 400 + 1.5*200 = 700
    expect(tukeyUpperFence([100, 200, 300, 400, 1000])).toBe(700);
    expect(tukeyUpperFence([100, 200, 300])).toBeNull();
    expect(tukeyUpperFence([100, 100, 100, 100])).toBeNull();

    expect(buildEditHistogram([0, 0, 1, 2, 4, 7, 15])).toEqual([
      { bucket: "0", count: 2 },
      { bucket: "1-2", count: 2 },
      { bucket: "3-5", count: 1 },
      { bucket: "6-10", count: 1 },
      { bucket: "11+", count: 1 },
    ]);
  });

  it("enforces admin-only RBAC on AI performance endpoints and pipeline proxy allowlist", async () => {
    expect(allowedPipelineCall("GET", "/api/metrics/ai-performance", "admin")).toBe(true);
    expect(allowedPipelineCall("GET", "/api/metrics/ai-performance", "specialist")).toBe(false);
    expect(allowedPipelineCall("GET", "/api/metrics/ai-performance", "patient")).toBe(false);

    // Unauthenticated -> 401
    const unauthRes = await aiPerformanceGet(buildGetRequest("/api/admin/ai-performance"));
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("Cache-Control")).toBe("no-store");

    // Patient -> 403
    await signInAs("patient");
    const patientRes = await aiPerformanceGet(buildGetRequest("/api/admin/ai-performance"));
    expect(patientRes.status).toBe(403);

    // Specialist -> 403
    await signInAs("specialist");
    const specRes = await aiPerformanceGet(buildGetRequest("/api/admin/ai-performance"));
    expect(specRes.status).toBe(403);
    const specPatientRes = await patientAiPerformanceGet(
      buildGetRequest("/api/admin/ai-performance/patients/00000000-0000-4000-8000-000000000001"),
      { params: Promise.resolve({ patientId: "00000000-0000-4000-8000-000000000001" }) }
    );
    expect(specPatientRes.status).toBe(403);

    // Admin -> 200 + validation checks (400/404)
    await signInAs("admin");
    const adminRes = await aiPerformanceGet(buildGetRequest("/api/admin/ai-performance"));
    expect(adminRes.status).toBe(200);
    expect(adminRes.headers.get("Cache-Control")).toBe("no-store");

    const badUuidRes = await patientAiPerformanceGet(
      buildGetRequest("/api/admin/ai-performance/patients/not-a-uuid"),
      { params: Promise.resolve({ patientId: "not-a-uuid" }) }
    );
    expect(badUuidRes.status).toBe(400);

    const missingPatientRes = await patientAiPerformanceGet(
      buildGetRequest("/api/admin/ai-performance/patients/00000000-0000-4000-8000-000000009999"),
      { params: Promise.resolve({ patientId: "00000000-0000-4000-8000-000000009999" }) }
    );
    expect(missingPatientRes.status).toBe(404);
  });

  it("captures stage timings, field edit diffs (zero PII), and CRF approval metrics end-to-end", async () => {
    const specialist = await signInAs("specialist");
    const created = await createPatientSubmission({
      user: specialist,
      input: {
        patientName: "SENTINEL_PATIENT_FULLNAME_PII",
        studyId: "SLER-901",
        utcOffsetMinutes: 420,
        files: [{ name: "lab.png", mimeType: "image/png", sizeBytes: PNG.length, isImage: true }],
      },
      db: testDb.db,
    });
    const docId = created.record.uploadedFiles![0].id;
    await storeSubmissionImage({
      user: specialist,
      submissionId: created.dbSubmissionId,
      documentId: docId,
      bytes: PNG,
      db: testDb.db,
    });

    const [storedDoc] = await testDb.db
      .select({ sha256: uploadedDocuments.sha256 })
      .from(uploadedDocuments)
      .where(eq(uploadedDocuments.id, docId));

    const AUTO_PLAN = {
      sha256: storedDoc?.sha256 ?? "",
      crop: [0, 10, 100, 200],
      masks: [],
      mask_polygons: [],
      automatic: true,
      reviewed: true,
    };

    // Mock Python backend responses
    const backendCall: PipelineCall = async (method, pathName, query = {}) => {
      if (pathName === "/api/privacy-proposals" && method === "POST") {
        return { job_id: "priv-1", status: "queued" };
      }
      if (pathName === "/api/privacy-proposals") {
        return { job_id: query.job_id, status: "completed", duration_ms: 42.5, automatic_plan: AUTO_PLAN };
      }
      if (pathName === "/api/intakes" && method === "POST") {
        return { status: "created", job: { job_id: "intake-ai-901" } };
      }
      if (pathName === "/api/intakes") {
        return {
          jobs: [{ job_id: "intake-ai-901", status: "completed", case_id: "case-ai-901" }],
        };
      }
      if (pathName === "/api/metrics/ai-performance") {
        return {
          schema_version: "ai-performance-metrics-0.1",
          generated_at_utc: "2026-12-03T10:00:00Z",
          case_id: null,
          summary: {},
          intakes: [
            {
              job_id: "intake-ai-901",
              case_id: "case-ai-901",
              registry_code: "BN-901",
              status: "completed",
              engine: "tokenharbor",
              model: "gemini-2.5-pro",
              expected_files: 1,
              uploaded_files: 1,
              ocr_duration_ms: 120.4,
              deid_duration_ms: 65.2,
              ai_extraction_duration_ms: 890.6,
              total_duration_ms: 1120.0,
              deid_blocked_count: 0,
              no_content_count: 0,
              ocr_agreement: { match: 8, mismatch: 1, unchecked: 1, disagreements: 1 },
              observations: 10,
            },
          ],
          cases: [
            {
              case_id: "case-ai-901",
              registry_code: "BN-901",
              study_id: "SLER-901",
              latest_engine: "tokenharbor",
              latest_model: "gemini-2.5-pro",
              timings: {
                ocr_duration_ms: 120.4,
                deid_duration_ms: 65.2,
                ai_extraction_duration_ms: 890.6,
                total_duration_ms: 1120.0,
              },
              observation_metrics: {
                total: 10,
                pending: 0,
                accepted_unchanged: 8,
                corrected: 2,
                rejected: 0,
                accuracy_rate: 0.8,
              },
              crf_metrics: {
                reviewed: false,
                model: "gemini-2.5-pro",
                suggestions_duration_ms: 400,
                origin_counts: {},
                edit_count: 0,
                ai_proposed_slots: 0,
                ai_accepted_slots: 0,
                ai_overridden_slots: 0,
              },
              edit_count_total: 2,
            },
          ],
          audit_events: [],
        };
      }
      return { status: "ok" };
    };

    const startStatus = await startSubmissionPipeline(created.dbSubmissionId, {
      db: testDb.db,
      call: backendCall,
      sleep: async () => {},
      pollMs: 0,
    });
    expect(startStatus).toBe("processing");

    const updatedCount = await refreshPipelineStatuses({ db: testDb.db, call: backendCall });
    expect(updatedCount).toBe(1);

    const [runAfterRefresh] = await testDb.db
      .select()
      .from(aiPipelineRuns)
      .where(eq(aiPipelineRuns.submissionId, created.dbSubmissionId));
    expect(runAfterRefresh).toBeTruthy();
    expect(runAfterRefresh.engine).toBe("tokenharbor");
    expect(runAfterRefresh.modelName).toBe("gemini-2.5-pro");
    expect(runAfterRefresh.ocrDurationMs).toBe(120.4);
    expect(runAfterRefresh.deidDurationMs).toBe(65.2);
    expect(runAfterRefresh.aiExtractionDurationMs).toBe(890.6);
    expect(runAfterRefresh.totalDurationMs).toBe(1120.0);
    expect(runAfterRefresh.ocrAgreementCount).toBe(8);
    expect(runAfterRefresh.ocrDisagreementCount).toBe(1);

    // Patch submission record -> diff edits into ai_field_edits (strictly PII-free)
    const modified = structuredClone(created.record);
    modified.ocrFields[0].value = "SENTINEL_RAW_LAB_VALUE_999";
    modified.ocrFields[0].status = "user_verified";
    modified.eularAcrCriteria[0].checked = !modified.eularAcrCriteria[0].checked;
    modified.fever = "YES";
    await updateSubmissionRecord({
      user: specialist,
      idOrKey: created.dbSubmissionId,
      updatedRecord: modified,
      db: testDb.db,
    });

    const [runAfterPatch] = await testDb.db
      .select()
      .from(aiPipelineRuns)
      .where(eq(aiPipelineRuns.submissionId, created.dbSubmissionId));
    // Prior run had 2 obs corrections; patch adds 1 non-manual edit (eularAcr) and 2 manual_entry edits (manual_required ocrField + fever)
    expect(runAfterPatch.editedFieldCount).toBe(3);
    expect(runAfterPatch.manualEntryCount).toBe(2);

    const fieldEdits = await testDb.db
      .select()
      .from(aiFieldEdits)
      .where(eq(aiFieldEdits.submissionId, created.dbSubmissionId));
    expect(fieldEdits.length).toBeGreaterThanOrEqual(3);
    expect(fieldEdits.some((e) => e.fieldSection === "eular_acr")).toBe(true);
    expect(fieldEdits.some((e) => e.fieldCode === "medicalHistory.fever")).toBe(true);

    // Also test CRF approval telemetry recording via recordCrfApprovalMetrics
    await recordCrfApprovalMetrics({
      caseId: "case-ai-901",
      view: {
        source_snapshot: "snap",
        draft_sha256: "draft",
        fields: [
          { slot: "CV01/result", label: "CV", section: "Cardiovascular", component: "result", choices: [], options: [] },
          { slot: "ADM01/result", label: "ID", section: "Admin", component: "result", choices: [], options: [] },
        ],
        review: null,
        sources: {},
        auto_review: { version: "auto-review-1", eligible: 5 },
        model: "gemini-2.5-pro",
      },
      receipt: {
        case_id: "case-ai-901",
        values: {
          "CV01/result": { id: "m1", origin: "manual_crf" },
          "ADM01/result": { id: "m2", origin: "manual_entry" },
          "REN01/result": { id: "s1", origin: "source" },
        },
        edit_summary: {
          total_slots: 3,
          origin_counts: { source: 1, llm_suggestion: 0, knowledge_rule: 0, manual_crf: 1, manual_entry: 1 },
          edited_slots: 2,
          edited_slot_codes: ["ADM01/result", "CV01/result"],
          ai_proposed_slots: 1,
          ai_accepted_slots: 0,
          ai_overridden_slots: 1,
          overridden_slot_codes: ["CV01/result"],
        },
      },
      actorUserId: specialist.id,
      actorRole: specialist.role,
      db: testDb.db,
    });

    // Sign in as admin and verify GET /api/admin/ai-performance, /patients/[id], CSV, and audit-logs
    await signInAs("admin");
    const perfRes = await aiPerformanceGet(buildGetRequest("/api/admin/ai-performance"));
    expect(perfRes.status).toBe(200);
    const perf = (await perfRes.json()) as AdminAiPerformanceResult;
    expect(perf.kpis.totalRuns).toBe(1);
    expect(perf.kpis.editedFieldTotal).toBe(1);
    expect(perf.kpis.manualEntryTotal).toBe(1);
    expect(perf.patients[0].totalEdits).toBe(2);
    expect(perf.kpis.reviewedFieldTotal).toBe(3);
    expect(perf.kpis.accuracyRate).toBeCloseTo(1 / 3, 3);
    expect(perf.kpis.ocrAgreementRate).toBeCloseTo(8 / 9, 3);
    expect(perf.kpis.accuracyWilson95.rate).not.toBeNull();
    expect(perf.fieldHotspots.length).toBeGreaterThanOrEqual(3);
    expect(perf.patients[0].studyId).toBe("SLER-901");

    const patientDetailRes = await patientAiPerformanceGet(
      buildGetRequest(`/api/admin/ai-performance/patients/${created.patientProfileId}`),
      { params: Promise.resolve({ patientId: created.patientProfileId! }) }
    );
    expect(patientDetailRes.status).toBe(200);
    const detail = (await patientDetailRes.json()) as PatientAiPerformanceDeepDive;
    expect(detail.studyId).toBe("SLER-901");
    expect(detail.runs).toHaveLength(1);
    expect(detail.fieldEdits.length).toBeGreaterThanOrEqual(4);
    expect(detail.auditLogs.length).toBeGreaterThanOrEqual(2);

    // Zero PII enforcement: patient name and raw edited value must NEVER appear anywhere
    const serialized = JSON.stringify([perf, detail]);
    expect(serialized).not.toContain("SENTINEL_PATIENT_FULLNAME_PII");
    expect(serialized).not.toContain("SENTINEL_RAW_LAB_VALUE_999");

    // Per-patient vs all-patient audit-logs query with category=ai_performance
    const auditRes = await adminAuditGet(
      buildGetRequest(
        `/api/admin/audit-logs?category=ai_performance&patientProfileId=${created.patientProfileId}`
      )
    );
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as AdminAuditResult;
    expect(auditBody.items.length).toBeGreaterThanOrEqual(2);
    expect(auditBody.items.every((item) => item.patientProfileId === created.patientProfileId)).toBe(true);
    expect(auditBody.items.every((item) => item.action.startsWith("ai_performance."))).toBe(true);
  });

  it("handles offline Python sync gracefully, detects Tukey/SLA anomalies, and sanitizes CSV exports", async () => {
    await signInAs("admin");
    const specialist = await signInAs("specialist");
    const s1 = await createPatientSubmission({
      user: specialist,
      input: { patientName: "P1", studyId: "=CMD|'/C calc'!A0", utcOffsetMinutes: 420, files: [] },
      db: testDb.db,
    });
    const s2 = await createPatientSubmission({
      user: specialist,
      input: { patientName: "P2", studyId: "SLER-902", utcOffsetMinutes: 420, files: [] },
      db: testDb.db,
    });

    // Seed 4 normal runs + 1 extreme outlier run for Tukey IQR fence & SLA check
    const durations = [1000, 1200, 1100, 1300, 200_000];
    for (let i = 0; i < durations.length; i += 1) {
      const targetSub = i === 4 ? s1 : s2;
      await upsertAiPipelineRun(
        {
          submissionId: targetSub.dbSubmissionId,
          patientProfileId: targetSub.patientProfileId,
          studyId: targetSub.record.studyId,
          pipelineIntakeId: `intake-tukey-${i}`,
          engine: i === 4 ? "gemini" : "tokenharbor",
          modelName: i === 4 ? "gemini-2.5-pro" : "deepseek-v4.1-flash:free",
          status: i === 4 ? "completed" : "completed",
          ocrDurationMs: 200,
          deidDurationMs: 100,
          aiExtractionDurationMs: durations[i] - 300,
          totalDurationMs: durations[i],
          extractedFieldCount: 20,
          reviewedFieldCount: 20,
          unchangedFieldCount: i === 4 ? 10 : 20,
          editedFieldCount: i === 4 ? 10 : 0,
        },
        testDb.db
      );
    }

    // Graceful offline Python sync
    const offlineResult = await queryAdminAiPerformance(
      { sync: true },
      { db: testDb.db, fetchPythonMetrics: async () => null }
    );
    expect(offlineResult.pythonSync.pythonOnline).toBe(false);
    expect(offlineResult.pythonSync.syncedCount).toBe(0);
    expect(offlineResult.kpis.totalRuns).toBe(5);
    expect(offlineResult.kpis.stpCount).toBe(4);
    expect(offlineResult.kpis.stpRate).toBe(0.8);
    expect(offlineResult.anomalies).toHaveLength(1);
    expect(offlineResult.anomalies[0].anomalyFlags).toEqual(
      expect.arrayContaining(["latency_tukey_outlier", "latency_sla_exceeded", "low_accuracy"])
    );
    expect(offlineResult.modelComparison.length).toBe(2);

    // Filter anomaliesOnly=true (over the 5 seeded runs before adding SLER-SYNC-1)
    const anomaliesOnly = await queryAdminAiPerformance(
      { anomaliesOnly: true },
      { db: testDb.db }
    );
    expect(anomaliesOnly.patients).toHaveLength(1);

    // Online Python sync: verify no double-counting of manual_entry or ocr disagreements
    const onlineResult = await queryAdminAiPerformance(
      { sync: true, studyId: "SLER-SYNC-1" },
      {
        db: testDb.db,
        fetchPythonMetrics: async () => ({
          schema_version: "ai-performance-metrics-0.1",
          generated_at_utc: "2026-12-03T12:00:00Z",
          case_id: null,
          summary: {},
          intakes: [
            {
              job_id: "intake-py-sync-1",
              case_id: "case-py-sync-1",
              registry_code: "SLER-SYNC-1",
              status: "completed",
              engine: "tokenharbor",
              model: "gemini-2.5-pro",
              expected_files: 1,
              uploaded_files: 1,
              ocr_duration_ms: 50,
              deid_duration_ms: 25,
              ai_extraction_duration_ms: 300,
              total_duration_ms: 375,
              ocr_agreement: { match: 9, mismatch: 1, unchecked: 0, disagreements: 1 },
              observations: 5,
            },
          ],
          cases: [
            {
              case_id: "case-py-sync-1",
              registry_code: "SLER-SYNC-1",
              study_id: "SLER-SYNC-1",
              latest_engine: "tokenharbor",
              latest_model: "gemini-2.5-pro",
              timings: { ocr_duration_ms: 50, deid_duration_ms: 25, ai_extraction_duration_ms: 300, total_duration_ms: 375 },
              observation_metrics: { total: 5, pending: 0, accepted_unchanged: 4, corrected: 1, rejected: 0, accuracy_rate: 0.8 },
              crf_metrics: {
                reviewed: true,
                model: "gemini-2.5-pro",
                suggestions_duration_ms: 200,
                origin_counts: { source: 2, llm_suggestion: 1, knowledge_rule: 0, manual_crf: 1, manual_entry: 2 },
                edit_count: 3,
                ai_proposed_slots: 2,
                ai_accepted_slots: 1,
                ai_overridden_slots: 1,
              },
              edit_count_total: 4,
            },
          ],
          audit_events: [],
        }),
      }
    );
    expect(onlineResult.pythonSync.pythonOnline).toBe(true);
    expect(onlineResult.pythonSync.syncedCount).toBe(1);
    expect(onlineResult.patients).toHaveLength(1);
    // obs corrected (1) + crf manual_crf (1) = 2; crf manual_entry = 2 -> totalEdits = 4 (never 6!)
    expect(onlineResult.patients[0].editedFieldCount).toBe(2);
    expect(onlineResult.patients[0].manualEntryCount).toBe(2);
    expect(onlineResult.patients[0].totalEdits).toBe(4);
    expect(onlineResult.patients[0].unchangedFieldCount).toBe(7); // 4 obs + 3 crf
    expect(onlineResult.patients[0].reviewedFieldCount).toBe(11); // 7 + 2 + 2
    expect(onlineResult.patients[0].ocrAgreementCount).toBe(9);
    expect(onlineResult.patients[0].ocrDisagreementCount).toBe(1); // max(1, 1), never 2!
    expect(onlineResult.kpis.ocrAgreementRate).toBe(0.9);

    // CSV export formula injection protection
    const csv = aiPerformanceToCsv(offlineResult.patients);
    expect(csv).toContain(`"'=CMD|'/C calc'!A0"`);
    expect(csv).not.toContain("P1");

    // callPipeline /api/crf/approve hook survives DB-less or mocked fetch environments
    const fetchMock = vi.fn(async (url: string, opts: RequestInit) => {
      if (opts.method === "POST") {
        return Response.json({ case_id: "case-mock", values: {}, edit_summary: { edited_slots: 0 } });
      }
      if (url.includes("/api/crf?")) {
        return Response.json({
          source_snapshot: "s",
          draft_sha256: "d",
          review_sha256: null,
          fields: [],
          review: null,
        });
      }
      return new Response('const TOKEN = "tok";');
    });
    vi.stubGlobal("fetch", fetchMock);
    const approveRes = await callPipeline(
      "POST",
      "/api/crf/approve",
      new URLSearchParams(),
      {
        json: {
          case_id: "case-mock",
          source_snapshot: "s",
          draft_sha256: "d",
          expected_review_sha256: null,
          selections: {},
          manual_values: {},
        },
      },
      { name: "Dr Test", role: "specialist" }
    );
    expect(approveRes.status).toBe(200);
  });
});

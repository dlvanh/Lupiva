import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TRANSLATIONS, type Language } from "@/data/translations";
import type { AdminAuditResult } from "@/lib/adminService";
import type {
  AdminAiPerformanceResult,
  PatientAiPerformanceDeepDive,
} from "@/lib/aiAnalytics";

const state = vi.hoisted(() => ({
  language: "en" as Language,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

vi.mock("@/lib/newSubmissionStore", () => ({
  useNewSubmissions: () => ({ count: 0, latest: [] }),
}));

vi.mock("@/context/LupivaContext", () => ({
  useLupiva: () => ({
    language: state.language,
    toggleLanguage: vi.fn(),
    setLanguage: vi.fn(),
    t: TRANSLATIONS[state.language],
    currentUser: {
      id: "00000000-0000-4000-8000-000000000003",
      name: "System Administrator",
      role: "admin",
      title: "Platform & Security Administrator",
      email: "admin.lupiva@example.test",
      departmentOrRegistryId: "Lupiva Operations",
      badgeText: "System Admin",
      consentSigned: true,
    },
    logout: vi.fn(),
    crfPatients: [],
    isActionGuideOpen: false,
    setIsActionGuideOpen: vi.fn(),
    toast: null,
    dismissToast: vi.fn(),
    showToast: vi.fn(),
  }),
}));

import { AdminDashboardClient } from "@/components/admin/AdminDashboardClient";
import { AiPerformancePanel } from "@/components/admin/AiPerformancePanel";
import { getAdminCopy } from "@/components/admin/adminTranslations";

const SAMPLE_AI_DATA: AdminAiPerformanceResult = {
  generatedAt: "2026-12-03T12:00:00.000Z",
  pythonSync: {
    syncedCount: 4,
    pythonOnline: true,
    pythonGeneratedAt: "2026-12-03T11:59:00.000Z",
  },
  filters: {
    dateFrom: "",
    dateTo: "",
    engine: "all",
    model: "all",
    patientId: "",
    studyId: "",
    anomaliesOnly: false,
  },
  kpis: {
    totalRuns: 5,
    completedRuns: 5,
    failedRuns: 0,
    uniquePatients: 4,
    reviewedFieldTotal: 40,
    unchangedFieldTotal: 36,
    editedFieldTotal: 3,
    manualEntryTotal: 1,
    accuracyRate: 0.9,
    accuracyWilson95: { rate: 0.9, lower: 0.7695, upper: 0.9604 },
    clopperPearsonErrorUpper95: 0.2073,
    stpRate: 0.6,
    stpCount: 3,
    stpDenominator: 5,
    ocrAgreementRate: 0.92,
    autoReviewEligibilityRate: 0.75,
    medianEditsPerPatient: 1,
    iqrEditsPerPatient: 2,
    p90EditsPerPatient: 4,
    medianTotalDurationMs: 2450,
    p95TotalDurationMs: 12400,
    anomalyCount: 1,
    deidBlockedTotal: 1,
    deidHeldTotal: 1,
  },
  stageLatencies: {
    ocr: { count: 5, min: 110, max: 480, mean: 240, stddev: 130, iqr: 120, q1: 150, q3: 270, p50: 210, p90: 410, p95: 445, p99: 473 },
    deid: { count: 5, min: 60, max: 190, mean: 110, stddev: 50, iqr: 60, q1: 80, q3: 140, p50: 95, p90: 170, p95: 180, p99: 188 },
    aiExtraction: { count: 5, min: 900, max: 11500, mean: 3400, stddev: 4500, iqr: 900, q1: 1100, q3: 2000, p50: 1850, p90: 8500, p95: 10000, p99: 11200 },
    total: { count: 5, min: 1150, max: 12400, mean: 3900, stddev: 4700, iqr: 1100, q1: 1400, q3: 2500, p50: 2450, p90: 9400, p95: 12400, p99: 12400 },
  },
  thresholds: {
    latencyTukeyUpperMs: 4150,
    editsTukeyUpper: 5,
    latencySlaMs: 180000,
    lowAccuracyThreshold: 0.7,
  },
  editHistogram: [
    { bucket: "0", count: 3 },
    { bucket: "1-2", count: 1 },
    { bucket: "3-5", count: 1 },
    { bucket: "6-10", count: 0 },
    { bucket: "11+", count: 0 },
  ],
  fieldHotspots: [
    {
      fieldCode: "HEM05/result",
      fieldSection: "Hematology",
      editCount: 3,
      correctedCount: 2,
      manualEntryCount: 1,
      manualCrfCount: 0,
      overriddenCount: 0,
      avgConfidence: 82.5,
    },
  ],
  trends: {
    daily: [
      { period: "2026-12-01", runCount: 2, completedCount: 2, failedCount: 0, accuracyRate: 0.85, avgTotalDurationMs: 2100, p50TotalDurationMs: 2100, p95TotalDurationMs: 2400, totalEdits: 3, editRate: 0.15 },
      { period: "2026-12-02", runCount: 3, completedCount: 3, failedCount: 0, accuracyRate: 0.93, avgTotalDurationMs: 2600, p50TotalDurationMs: 2450, p95TotalDurationMs: 12400, totalEdits: 1, editRate: 0.05 },
    ],
    weekly: [
      { period: "2026-W49", runCount: 5, completedCount: 5, failedCount: 0, accuracyRate: 0.9, avgTotalDurationMs: 3900, p50TotalDurationMs: 2450, p95TotalDurationMs: 12400, totalEdits: 4, editRate: 0.1 },
    ],
  },
  modelComparison: [
    {
      engine: "tokenharbor",
      modelName: "gemini-2.5-pro",
      runCount: 5,
      completedCount: 5,
      failedCount: 0,
      accuracyRate: 0.9,
      wilson95: { rate: 0.9, lower: 0.7695, upper: 0.9604 },
      p50TotalDurationMs: 2450,
      p95TotalDurationMs: 12400,
      avgOcrDurationMs: 240,
      avgDeidDurationMs: 110,
      avgAiExtractionDurationMs: 3400,
      avgEditsPerRun: 0.8,
      ocrAgreementRate: 0.92,
    },
  ],
  anomalies: [],
  patients: [
    {
      patientProfileId: "00000000-0000-4000-8000-000000000101",
      studyId: "SLER-001",
      submissionId: "00000000-0000-4000-8000-000000000201",
      runId: "00000000-0000-4000-8000-000000000301",
      pipelineIntakeId: "intake-sler-001",
      engine: "tokenharbor",
      modelName: "gemini-2.5-pro",
      status: "completed",
      documentCount: 2,
      ocrDurationMs: 480,
      deidDurationMs: 190,
      aiExtractionDurationMs: 11500,
      totalDurationMs: 12400,
      deidBlockedCount: 1,
      deidHeldCount: 0,
      extractedFieldCount: 12,
      autoReviewEligibleCount: 9,
      ocrAgreementCount: 11,
      ocrDisagreementCount: 1,
      reviewedFieldCount: 12,
      unchangedFieldCount: 9,
      editedFieldCount: 2,
      manualEntryCount: 1,
      totalEdits: 3,
      editRatePerField: 0.25,
      accuracyRate: 0.75,
      isAnomaly: true,
      anomalyFlags: ["latency_tukey_outlier", "deid_blocked"],
      createdAt: "2026-12-02T10:00:00.000Z",
      completedAt: "2026-12-02T10:00:12.400Z",
    },
  ],
  availableEngines: ["tokenharbor"],
  availableModels: ["gemini-2.5-pro"],
  pagination: {
    page: 1,
    pageSize: 15,
    totalItems: 1,
    totalPages: 1,
    hasPreviousPage: false,
    hasNextPage: false,
  },
};

const SAMPLE_PATIENT_DETAIL: PatientAiPerformanceDeepDive = {
  patientProfileId: "00000000-0000-4000-8000-000000000101",
  studyId: "SLER-001",
  summary: {
    runCount: 1,
    completedRuns: 1,
    failedRuns: 0,
    reviewedFieldTotal: 12,
    unchangedFieldTotal: 9,
    editedFieldTotal: 2,
    manualEntryTotal: 1,
    totalEdits: 3,
    accuracyRate: 0.75,
    accuracyWilson95: { rate: 0.75, lower: 0.4677, upper: 0.9111 },
    avgOcrDurationMs: 480,
    avgDeidDurationMs: 190,
    avgAiExtractionDurationMs: 11500,
    avgTotalDurationMs: 12400,
  },
  runs: SAMPLE_AI_DATA.patients,
  fieldEdits: [
    {
      id: "edit-1",
      runId: "00000000-0000-4000-8000-000000000301",
      submissionId: "00000000-0000-4000-8000-000000000201",
      fieldCode: "HEM05/result",
      fieldSection: "Hematology",
      editSource: "crf_approve",
      editKind: "corrected",
      aiConfidence: 82.5,
      createdAt: "2026-12-02T10:05:00.000Z",
    },
  ],
  fieldHotspots: SAMPLE_AI_DATA.fieldHotspots,
  auditLogs: [
    {
      id: "audit-pat-1",
      action: "ai_performance.crf_approved",
      actorRole: "specialist",
      targetType: "crf_submission",
      targetId: "00000000-0000-4000-8000-000000000201",
      studyId: "SLER-001",
      metadata: { editedFieldCount: 2, manualEntryCount: 1 },
      createdAt: "2026-12-02T10:05:00.000Z",
    },
  ],
};

const SAMPLE_AUDIT: AdminAuditResult = {
  items: [
    {
      id: "audit-pat-1",
      actorUserId: null,
      actorName: null,
      actorRole: "specialist",
      action: "ai_performance.crf_approved",
      targetType: "crf_submission",
      targetId: "00000000-0000-4000-8000-000000000201",
      patientProfileId: "00000000-0000-4000-8000-000000000101",
      studyId: "SLER-001",
      ipAddress: "127.0.0.1",
      userAgent: "vitest",
      metadata: { editedFieldCount: 2, manualEntryCount: 1 },
      isSecurityAlert: false,
      createdAt: "2026-12-02T10:05:00.000Z",
    },
  ],
  summary: {
    total: 1,
    authEvents: 0,
    securityAlerts: 0,
    submissionEvents: 0,
    adminEvents: 0,
    aiPerformanceEvents: 1,
  },
  pagination: {
    page: 1,
    pageSize: 15,
    totalItems: 1,
    totalPages: 1,
    hasPreviousPage: false,
    hasNextPage: false,
  },
  availableActions: ["ai_performance.crf_approved"],
};

function baseProps(lang: Language) {
  return {
    data: SAMPLE_AI_DATA,
    copy: getAdminCopy(lang),
    loading: false,
    syncing: false,
    error: null,
    datePreset: "all" as const,
    dateFrom: "",
    dateTo: "",
    engineFilter: "all",
    modelFilter: "all",
    studyIdFilter: "",
    anomaliesOnly: false,
    onPresetChange: () => {},
    onDateFromChange: () => {},
    onDateToChange: () => {},
    onEngineChange: () => {},
    onModelChange: () => {},
    onStudyIdChange: () => {},
    onAnomaliesOnlyChange: () => {},
    onResetFilters: () => {},
    onSync: () => {},
    onExportCsv: () => {},
    onPageChange: () => {},
    selectedPatientId: null,
    selectedStudyId: null,
    drawerOpen: false,
    patientDetail: null,
    patientDetailLoading: false,
    onInspectPatient: () => {},
    onClosePatientDetail: () => {},
    auditData: SAMPLE_AUDIT,
    auditLoading: false,
    auditScope: "all" as const,
    auditCategory: "all" as const,
    onAuditScopeChange: () => {},
    onAuditCategoryChange: () => {},
    onAuditPageChange: () => {},
    onExportAuditCsv: () => {},
  };
}

describe("AI Performance Panel SSR rendering & localization", () => {
  it("renders populated AI performance analytics, SVG charts, drill-down drawer, and audit explorer in EN without font-mono", () => {
    const html = renderToStaticMarkup(
      <AiPerformancePanel
        {...baseProps("en")}
        selectedPatientId="00000000-0000-4000-8000-000000000101"
        selectedStudyId="SLER-001"
        drawerOpen
        patientDetail={SAMPLE_PATIENT_DETAIL}
        auditScope="selected"
        initialExpandedAuditId="audit-pat-1"
      />
    );

    expect(html).not.toContain("font-mono");
    expect(html).toContain("AI Performance &amp; Statistical Analysis");
    expect(html).toContain("90.0%");
    expect(html).toContain("77.0%");
    expect(html).toContain("20.7%");
    expect(html).toContain("60.0%");
    expect(html).toContain("92.0%");
    expect(html).toContain("HEM05/result");
    expect(html).toContain("SLER-001");
    expect(html).toContain("Latency Tukey Outlier");
    expect(html).toContain("de-ID Blocked");
    expect(html).toContain('role="img"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain("ai_performance.crf_approved");
    expect(html).toContain("Sanitized Metadata JSON");
  });

  it("renders Vietnamese copy cleanly without font-mono", () => {
    const html = renderToStaticMarkup(<AiPerformancePanel {...baseProps("vi")} />);
    expect(html).not.toContain("font-mono");
    expect(html).toContain("Phân tích Hiệu năng AI &amp; Thống kê");
    expect(html).toContain("KTC Wilson 95%");
    expect(html).toContain("Tỷ lệ không cần sửa (STP)");
    expect(html).toContain("Đồng thuận OCR–LLM");
    expect(html).toContain("Điểm nóng Trường dữ liệu hay bị sửa");
  });

  it("renders loading, empty, and error states cleanly", () => {
    const loadingHtml = renderToStaticMarkup(
      <AiPerformancePanel {...baseProps("en")} data={null} loading />
    );
    expect(loadingHtml).toContain('aria-busy="true"');
    expect(loadingHtml).toContain("Loading AI performance analytics...");

    const emptyHtml = renderToStaticMarkup(
      <AiPerformancePanel
        {...baseProps("en")}
        data={{
          ...SAMPLE_AI_DATA,
          kpis: { ...SAMPLE_AI_DATA.kpis, totalRuns: 0 },
          patients: [],
        }}
      />
    );
    expect(emptyHtml).toContain('id="admin-ai-empty-state"');

    const errorHtml = renderToStaticMarkup(
      <AiPerformancePanel
        {...baseProps("en")}
        error="Failed to load AI analytics"
      />
    );
    expect(errorHtml).toContain('id="admin-ai-error"');
    expect(errorHtml).toContain("Failed to load AI analytics");
  });

  it("wires the ai_performance tab into AdminDashboardClient without exposing plaintext PII or font-mono", () => {
    state.language = "en";
    const html = renderToStaticMarkup(
      <AdminDashboardClient
        initialSnapshot={{
          initialTab: "ai_performance",
          aiPerformance: SAMPLE_AI_DATA,
          aiAudit: SAMPLE_AUDIT,
        }}
      />
    );
    expect(html).not.toContain("font-mono");
    expect(html).toContain('id="admin-tab-ai_performance"');
    expect(html).toContain('id="admin-panel-ai-performance"');
    expect(html).toContain("SLER-001");
  });
});

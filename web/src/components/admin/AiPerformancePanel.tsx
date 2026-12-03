"use client";

import React, { useEffect, useState } from "react";
import type { AdminAuditResult } from "@/lib/adminService";
import type {
  AdminAiPerformanceResult,
  AnomalyFlag,
  PatientAiPerformanceDeepDive,
  PatientAiPerformanceRow,
} from "@/lib/aiAnalytics";
import {
  AccuracyTrendChart,
  EditHistogramChart,
  FieldHotspotsChart,
  StageLatencyCharts,
  formatMs,
  formatPct,
} from "./AiPerformanceCharts";
import type { AdminCopy } from "./adminTranslations";
import type { AuditCategoryFilter } from "./AuditLogPanel";

export type DateWindowPreset = "7d" | "30d" | "90d" | "all";
export type AiAuditScopeMode = "all" | "selected";

export interface AiPerformancePanelProps {
  data: AdminAiPerformanceResult | null;
  copy: AdminCopy;
  loading: boolean;
  syncing: boolean;
  error: string | null;
  datePreset: DateWindowPreset;
  dateFrom: string;
  dateTo: string;
  engineFilter: string;
  modelFilter: string;
  studyIdFilter: string;
  anomaliesOnly: boolean;
  onPresetChange: (preset: DateWindowPreset) => void;
  onDateFromChange: (val: string) => void;
  onDateToChange: (val: string) => void;
  onEngineChange: (val: string) => void;
  onModelChange: (val: string) => void;
  onStudyIdChange: (val: string) => void;
  onAnomaliesOnlyChange: (val: boolean) => void;
  onResetFilters: () => void;
  onSync: () => void;
  onExportCsv: () => void;
  onPageChange: (page: number) => void;
  selectedPatientId: string | null;
  selectedStudyId: string | null;
  drawerOpen?: boolean;
  patientDetail: PatientAiPerformanceDeepDive | null;
  patientDetailLoading: boolean;
  onInspectPatient: (row: PatientAiPerformanceRow) => void;
  onClosePatientDetail: () => void;
  auditData: AdminAuditResult | null;
  auditLoading: boolean;
  auditScope: AiAuditScopeMode;
  auditCategory: AuditCategoryFilter;
  onAuditScopeChange: (scope: AiAuditScopeMode) => void;
  onAuditCategoryChange: (cat: AuditCategoryFilter) => void;
  onAuditPageChange: (page: number) => void;
  onExportAuditCsv: () => void;
  initialExpandedAuditId?: string | null;
}

function anomalyBadgeStyle(flag: AnomalyFlag): string {
  if (flag === "pipeline_failed" || flag === "low_accuracy") {
    return "border-rose-200 bg-rose-50 text-rose-800";
  }
  if (flag === "deid_blocked") {
    return "border-indigo-200 bg-indigo-50 text-indigo-800";
  }
  return "border-amber-200 bg-amber-50 text-amber-900";
}

function statusPillStyle(status: string): string {
  if (status === "completed") return "bg-emerald-50 text-emerald-800 border-emerald-200";
  if (status === "failed") return "bg-rose-50 text-rose-800 border-rose-200";
  if (status === "privacy_review") return "bg-amber-50 text-amber-900 border-amber-200";
  return "bg-sky-50 text-sky-800 border-sky-200";
}

export function AiPerformancePanel({
  data,
  copy,
  loading,
  syncing,
  error,
  datePreset,
  dateFrom,
  dateTo,
  engineFilter,
  modelFilter,
  studyIdFilter,
  anomaliesOnly,
  onPresetChange,
  onDateFromChange,
  onDateToChange,
  onEngineChange,
  onModelChange,
  onStudyIdChange,
  onAnomaliesOnlyChange,
  onResetFilters,
  onSync,
  onExportCsv,
  onPageChange,
  selectedPatientId,
  selectedStudyId,
  drawerOpen: drawerOpenProp,
  patientDetail,
  patientDetailLoading,
  onInspectPatient,
  onClosePatientDetail,
  auditData,
  auditLoading,
  auditScope,
  auditCategory,
  onAuditScopeChange,
  onAuditCategoryChange,
  onAuditPageChange,
  onExportAuditCsv,
  initialExpandedAuditId = null,
}: AiPerformancePanelProps) {
  const drawerOpen = drawerOpenProp ?? Boolean(selectedPatientId && (patientDetail || patientDetailLoading));
  const [trendGranularity, setTrendGranularity] = useState<"daily" | "weekly">("daily");
  const [expandedAuditId, setExpandedAuditId] = useState<string | null>(initialExpandedAuditId);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClosePatientDetail();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen, onClosePatientDetail]);

  const t = copy.aiPerformance;

  const renderHeader = () => (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="admin-ai-performance-heading" className="text-lg font-bold text-slate-900">
            {t.title}
          </h2>
          <span className="rounded-full border border-teal-200 bg-teal-50 px-2.5 py-0.5 text-[11px] font-semibold text-teal-800">
            {t.pseudonymousBadge}
          </span>
        </div>
        <p className="mt-0.5 text-xs text-slate-600">{t.subtitle}</p>
        {data && (
          <p className="mt-1 text-[11px] text-slate-500">
            {data.pythonSync.pythonOnline
              ? t.syncOnlineNote(data.pythonSync.syncedCount)
              : t.syncOfflineNote}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          id="admin-ai-btn-sync"
          disabled={syncing}
          onClick={onSync}
          className="min-h-9 cursor-pointer rounded-lg border border-teal-700 bg-teal-700 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-teal-800 disabled:opacity-60"
        >
          {syncing ? t.syncingBtn : t.syncBtn}
        </button>
        <button
          type="button"
          id="admin-ai-btn-export-csv"
          disabled={!data || data.kpis.totalRuns === 0}
          onClick={onExportCsv}
          className="min-h-9 cursor-pointer rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-800 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t.exportCsvBtn}
        </button>
      </div>
    </div>
  );

  if (loading && !data) {
    return (
      <section
        id="admin-panel-ai-performance"
        aria-labelledby="admin-ai-performance-heading"
        aria-busy="true"
        className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs sm:p-6"
      >
        {renderHeader()}
        <p className="mt-4 text-xs font-medium text-slate-500">{t.loading}</p>
        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div className="h-24 animate-pulse rounded-xl bg-slate-100" />
          <div className="h-24 animate-pulse rounded-xl bg-slate-100" />
          <div className="h-24 animate-pulse rounded-xl bg-slate-100" />
        </div>
      </section>
    );
  }

  return (
    <section
      id="admin-panel-ai-performance"
      aria-labelledby="admin-ai-performance-heading"
      className="space-y-6 rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs sm:p-6"
    >
      {renderHeader()}

      {error && (
        <div
          id="admin-ai-error"
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-900"
        >
          {error || t.errorFallback}
        </div>
      )}

      {/* 1. Filter & Action Bar */}
      <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs">
            {(
              [
                ["7d", t.preset7d],
                ["30d", t.preset30d],
                ["90d", t.preset90d],
                ["all", t.presetAll],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                id={`admin-ai-preset-${key}`}
                aria-pressed={datePreset === key}
                onClick={() => onPresetChange(key)}
                className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-semibold transition ${
                  datePreset === key
                    ? "bg-teal-700 text-white"
                    : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <input
            id="admin-ai-date-from"
            type="date"
            aria-label={copy.audit.dateFrom}
            value={dateFrom}
            onChange={(e) => onDateFromChange(e.target.value)}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs tabular-nums text-slate-900"
          />
          <input
            id="admin-ai-date-to"
            type="date"
            aria-label={copy.audit.dateTo}
            value={dateTo}
            onChange={(e) => onDateToChange(e.target.value)}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs tabular-nums text-slate-900"
          />

          <select
            id="admin-ai-engine-filter"
            aria-label={t.engineAll}
            value={engineFilter}
            onChange={(e) => onEngineChange(e.target.value)}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
          >
            <option value="all">{t.engineAll}</option>
            {(data?.availableEngines ?? []).map((eng) => (
              <option key={eng} value={eng}>
                {eng}
              </option>
            ))}
          </select>

          <select
            id="admin-ai-model-filter"
            aria-label={t.modelAll}
            value={modelFilter}
            onChange={(e) => onModelChange(e.target.value)}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
          >
            <option value="all">{t.modelAll}</option>
            {(data?.availableModels ?? []).map((mod) => (
              <option key={mod} value={mod}>
                {mod}
              </option>
            ))}
          </select>

          <input
            id="admin-ai-study-search"
            type="search"
            value={studyIdFilter}
            onChange={(e) => onStudyIdChange(e.target.value)}
            placeholder={t.studyIdPlaceholder}
            aria-label={t.studyIdPlaceholder}
            className="min-w-44 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900"
          />

          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-800">
            <input
              id="admin-ai-anomalies-toggle"
              type="checkbox"
              checked={anomaliesOnly}
              onChange={(e) => onAnomaliesOnlyChange(e.target.checked)}
              className="h-3.5 w-3.5 accent-teal-700"
            />
            <span>{t.anomaliesOnly}</span>
          </label>

          <button
            type="button"
            id="admin-ai-reset-filters"
            onClick={onResetFilters}
            className="cursor-pointer rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            {t.clearFilters}
          </button>
        </div>
      </div>

      {!data || data.kpis.totalRuns === 0 ? (
        <div
          id="admin-ai-empty-state"
          className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-8 text-center text-xs font-medium text-slate-600"
        >
          {t.empty}
        </div>
      ) : (
        <>
          {/* 2. Statistical KPI Strip */}
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-6">
            <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5 lg:col-span-2">
              <p className="text-[11px] font-semibold text-slate-500">{t.kpiAccuracy}</p>
              <p className="mt-1 text-2xl font-bold tabular-nums text-teal-800">
                {formatPct(data.kpis.accuracyRate)}
              </p>
              <p className="mt-1 text-[11px] tabular-nums text-slate-600">
                {t.kpiWilsonCi}:{" "}
                <strong>
                  {data.kpis.accuracyWilson95.lower !== null &&
                  data.kpis.accuracyWilson95.upper !== null
                    ? `[${formatPct(data.kpis.accuracyWilson95.lower)} – ${formatPct(
                        data.kpis.accuracyWilson95.upper
                      )}]`
                    : "—"}
                </strong>
              </p>
              <p className="mt-0.5 text-[11px] tabular-nums text-slate-500">
                {t.kpiUpperBound}: ≤ {formatPct(data.kpis.clopperPearsonErrorUpper95)} (N=
                {data.kpis.reviewedFieldTotal})
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
              <p className="text-[11px] font-semibold text-slate-500">{t.kpiStpRate}</p>
              <p className="mt-1 text-2xl font-bold tabular-nums text-slate-900">
                {formatPct(data.kpis.stpRate)}
              </p>
              <p className="mt-1 text-[11px] tabular-nums text-slate-500">
                {data.kpis.stpCount} / {data.kpis.stpDenominator}
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
              <p className="text-[11px] font-semibold text-slate-500">
                {t.kpiOcrAgreement}
              </p>
              <p className="mt-1 text-2xl font-bold tabular-nums text-slate-900">
                {formatPct(data.kpis.ocrAgreementRate)}
              </p>
              <p className="mt-1 text-[11px] tabular-nums text-slate-500">
                {t.kpiDeidSummary}: {data.kpis.deidBlockedTotal} / {data.kpis.deidHeldTotal}
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
              <p className="text-[11px] font-semibold text-slate-500">{t.kpiMedianEdits}</p>
              <p className="mt-1 text-2xl font-bold tabular-nums text-slate-900">
                {data.kpis.medianEditsPerPatient ?? "—"}
              </p>
              <p className="mt-1 text-[11px] tabular-nums text-slate-500">
                {t.kpiIqrP90}: {data.kpis.iqrEditsPerPatient ?? "—"} /{" "}
                {data.kpis.p90EditsPerPatient ?? "—"}
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
              <p className="text-[11px] font-semibold text-slate-500">{t.kpiLatency}</p>
              <p className="mt-1 text-2xl font-bold tabular-nums text-slate-900">
                {formatMs(data.kpis.medianTotalDurationMs)}
              </p>
              <p className="mt-1 text-[11px] tabular-nums text-slate-500">
                P95: {formatMs(data.kpis.p95TotalDurationMs)} · {t.kpiOutliers}:{" "}
                <strong
                  className={
                    data.kpis.anomalyCount > 0 ? "text-rose-700" : "text-slate-700"
                  }
                >
                  {data.kpis.anomalyCount}
                </strong>
              </p>
            </div>
          </div>

          {/* 3. Stage Latency Breakdown */}
          <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
            <div>
              <h3 className="text-sm font-bold text-slate-900">{t.stageHeading}</h3>
              <p className="text-xs text-slate-500">{t.stageSubheading}</p>
            </div>

            <StageLatencyCharts stageLatencies={data.stageLatencies} copy={copy} />

            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                  <tr>
                    <th className="px-3 py-2">{t.thStage}</th>
                    <th className="px-3 py-2">{t.thCount}</th>
                    <th className="px-3 py-2">{t.thP50}</th>
                    <th className="px-3 py-2">{t.thP90}</th>
                    <th className="px-3 py-2">{t.thP95}</th>
                    <th className="px-3 py-2">{t.thP99}</th>
                    <th className="px-3 py-2">{t.thMean}</th>
                    <th className="px-3 py-2">{t.thStddev}</th>
                    <th className="px-3 py-2">{t.thIqr}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 tabular-nums text-slate-800">
                  {(
                    [
                      [t.stageOcr, data.stageLatencies.ocr],
                      [t.stageDeid, data.stageLatencies.deid],
                      [t.stageAiExtraction, data.stageLatencies.aiExtraction],
                      [t.stageTotal, data.stageLatencies.total],
                    ] as const
                  ).map(([label, dist]) => (
                    <tr key={label} className="hover:bg-slate-50/70">
                      <td className="px-3 py-2 font-semibold text-slate-900">{label}</td>
                      <td className="px-3 py-2">{dist.count}</td>
                      <td className="px-3 py-2 font-semibold">{formatMs(dist.p50)}</td>
                      <td className="px-3 py-2">{formatMs(dist.p90)}</td>
                      <td className="px-3 py-2">{formatMs(dist.p95)}</td>
                      <td className="px-3 py-2">{formatMs(dist.p99)}</td>
                      <td className="px-3 py-2">{formatMs(dist.mean)}</td>
                      <td className="px-3 py-2">{formatMs(dist.stddev)}</td>
                      <td className="px-3 py-2">{formatMs(dist.iqr)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* 4. Statistical Charts Grid */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <AccuracyTrendChart
              daily={data.trends.daily}
              weekly={data.trends.weekly}
              granularity={trendGranularity}
              onGranularityChange={setTrendGranularity}
              copy={copy}
            />
            <EditHistogramChart histogram={data.editHistogram} copy={copy} />
            <FieldHotspotsChart hotspots={data.fieldHotspots} copy={copy} />

            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <h3 className="text-xs font-bold text-slate-900">{t.modelTableTitle}</h3>
              <div className="mt-3 overflow-x-auto">
                <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                  <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                    <tr>
                      <th className="px-2.5 py-2">{t.thEngineModel}</th>
                      <th className="px-2.5 py-2">{t.thRuns}</th>
                      <th className="px-2.5 py-2">{t.thAccuracyCi}</th>
                      <th className="px-2.5 py-2">{t.thP50}</th>
                      <th className="px-2.5 py-2">{t.thP95}</th>
                      <th className="px-2.5 py-2">{t.thAvgEdits}</th>
                      <th className="px-2.5 py-2">{t.thOcrAgree}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 tabular-nums text-slate-800">
                    {data.modelComparison.map((row) => (
                      <tr key={`${row.engine}-${row.modelName}`} className="hover:bg-slate-50/70">
                        <td className="px-2.5 py-2 font-semibold text-slate-900">
                          {row.engine} / {row.modelName}
                        </td>
                        <td className="px-2.5 py-2">{row.runCount}</td>
                        <td className="px-2.5 py-2">
                          {formatPct(row.accuracyRate)}{" "}
                          <span className="text-[10px] text-slate-500">
                            {row.wilson95.lower !== null
                              ? `(${formatPct(row.wilson95.lower)}–${formatPct(
                                  row.wilson95.upper
                                )})`
                              : ""}
                          </span>
                        </td>
                        <td className="px-2.5 py-2">{formatMs(row.p50TotalDurationMs)}</td>
                        <td className="px-2.5 py-2">{formatMs(row.p95TotalDurationMs)}</td>
                        <td className="px-2.5 py-2">{row.avgEditsPerRun ?? "—"}</td>
                        <td className="px-2.5 py-2">{formatPct(row.ocrAgreementRate)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* 5. Per-Patient Performance & Outlier Table */}
          <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-900">{t.patientsTableTitle}</h3>
                <p className="text-xs text-slate-500">{t.patientsTableSubtitle}</p>
              </div>
              <p className="text-[11px] tabular-nums text-slate-500">
                {t.tukeyNote}:{" "}
                {data.thresholds.latencyTukeyUpperMs !== null
                  ? formatMs(data.thresholds.latencyTukeyUpperMs)
                  : "—"}{" "}
                · Edits: {data.thresholds.editsTukeyUpper ?? "—"}
              </p>
            </div>

            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                  <tr>
                    <th className="px-3 py-2">{t.thStudyId}</th>
                    <th className="px-3 py-2">{t.thEngine}</th>
                    <th className="px-3 py-2">{t.thStatus}</th>
                    <th className="px-3 py-2">{t.thStageTimes}</th>
                    <th className="px-3 py-2">{t.thEdits}</th>
                    <th className="px-3 py-2">{t.thAccuracy}</th>
                    <th className="px-3 py-2">{t.thAnomalies}</th>
                    <th className="px-3 py-2 text-right">{t.thActions}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-slate-800">
                  {data.patients.map((row) => (
                    <tr
                      key={row.runId}
                      className={
                        selectedPatientId && selectedPatientId === row.patientProfileId
                          ? "bg-teal-50/70"
                          : "hover:bg-slate-50/70"
                      }
                    >
                      <td className="px-3 py-2.5 font-semibold tabular-nums text-slate-900">
                        {row.studyId}
                      </td>
                      <td className="px-3 py-2.5 text-[11px] text-slate-700">
                        {row.engine} / {row.modelName ?? "default"}
                      </td>
                      <td className="px-3 py-2.5">
                        <span
                          className={`inline-block rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusPillStyle(
                            row.status
                          )}`}
                        >
                          {row.status}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 tabular-nums text-[11px] text-slate-700">
                        {formatMs(row.ocrDurationMs)} / {formatMs(row.deidDurationMs)} /{" "}
                        {formatMs(row.aiExtractionDurationMs)} /{" "}
                        <strong className="text-slate-900">
                          {formatMs(row.totalDurationMs)}
                        </strong>
                      </td>
                      <td className="px-3 py-2.5 tabular-nums">
                        <strong>{row.totalEdits}</strong>{" "}
                        <span className="text-[11px] text-slate-500">
                          ({row.editedFieldCount} / {row.manualEntryCount})
                        </span>
                      </td>
                      <td className="px-3 py-2.5 tabular-nums font-semibold">
                        {formatPct(row.accuracyRate)}
                      </td>
                      <td className="px-3 py-2.5">
                        {row.anomalyFlags.length === 0 ? (
                          <span className="text-[11px] text-slate-400">—</span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {row.anomalyFlags.map((flag) => (
                              <span
                                key={flag}
                                className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${anomalyBadgeStyle(
                                  flag
                                )}`}
                              >
                                {t.anomalyLabels[flag]}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        {row.patientProfileId ? (
                          <button
                            type="button"
                            onClick={() => onInspectPatient(row)}
                            className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-100"
                          >
                            {t.inspectPatient}
                          </button>
                        ) : (
                          <span className="text-[11px] text-slate-400">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {data.pagination.totalPages > 1 && (
              <div className="flex items-center justify-between pt-2 text-xs text-slate-600">
                <span className="tabular-nums">
                  {copy.pagination.pageOf(
                    data.pagination.page,
                    data.pagination.totalPages,
                    data.pagination.totalItems
                  )}
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={!data.pagination.hasPreviousPage}
                    onClick={() => onPageChange(data.pagination.page - 1)}
                    className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1 font-semibold disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {copy.pagination.prev}
                  </button>
                  <button
                    type="button"
                    disabled={!data.pagination.hasNextPage}
                    onClick={() => onPageChange(data.pagination.page + 1)}
                    className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1 font-semibold disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {copy.pagination.next}
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {/* 6. Unified Audit Log Explorer (All Patients vs Selected Patient) */}
      <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/40 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-slate-900">{t.auditSectionTitle}</h3>
            <p className="text-xs text-slate-600">{t.auditSectionSubtitle}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs">
              <button
                type="button"
                id="admin-ai-audit-scope-all"
                aria-pressed={auditScope === "all"}
                onClick={() => onAuditScopeChange("all")}
                className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-semibold ${
                  auditScope === "all"
                    ? "bg-teal-700 text-white"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                {t.auditScopeAll}
              </button>
              <button
                type="button"
                id="admin-ai-audit-scope-selected"
                aria-pressed={auditScope === "selected"}
                disabled={!selectedPatientId}
                onClick={() => onAuditScopeChange("selected")}
                className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50 ${
                  auditScope === "selected"
                    ? "bg-teal-700 text-white"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                {t.auditScopeSelected}
                {selectedStudyId ? ` (${selectedStudyId})` : ""}
              </button>
            </div>

            <select
              id="admin-ai-audit-category"
              aria-label={copy.audit.categoryAll}
              value={auditCategory}
              onChange={(e) => onAuditCategoryChange(e.target.value as AuditCategoryFilter)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            >
              <option value="all">{copy.audit.categoryAll}</option>
              <option value="ai_performance">{copy.audit.categoryAiPerformance}</option>
              <option value="submission">{copy.audit.categorySubmission}</option>
              <option value="admin">{copy.audit.categoryAdmin}</option>
              <option value="auth">{copy.audit.categoryAuth}</option>
              <option value="security_alerts">{copy.audit.categoryAlerts}</option>
            </select>

            <button
              type="button"
              id="admin-ai-btn-export-audit-csv"
              disabled={!auditData || auditData.items.length === 0}
              onClick={onExportAuditCsv}
              className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t.auditExportCsv}
            </button>
          </div>
        </div>

        {auditScope === "selected" && selectedStudyId && (
          <p className="text-xs font-medium text-teal-800">
            {t.auditSelectedStudyLabel}: <strong className="tabular-nums">{selectedStudyId}</strong>
          </p>
        )}
        {!selectedPatientId && (
          <p className="text-[11px] text-slate-500">{t.auditSelectHint}</p>
        )}

        {auditLoading && !auditData ? (
          <div className="h-20 animate-pulse rounded-lg bg-slate-100" />
        ) : !auditData || auditData.items.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-300 bg-white p-4 text-center text-xs text-slate-500">
            {t.auditEmpty}
          </p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                <tr>
                  <th className="px-3 py-2">{copy.audit.thTime}</th>
                  <th className="px-3 py-2">{copy.audit.thAction}</th>
                  <th className="px-3 py-2">{t.thStudyId}</th>
                  <th className="px-3 py-2">{copy.audit.thActor}</th>
                  <th className="px-3 py-2 text-right">{copy.audit.thDetails}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-800">
                {auditData.items.map((log) => {
                  const open = expandedAuditId === log.id;
                  return (
                    <React.Fragment key={log.id}>
                      <tr className="hover:bg-slate-50/70">
                        <td className="px-3 py-2 tabular-nums text-[11px] text-slate-600">
                          {new Date(log.createdAt).toLocaleString()}
                        </td>
                        <td className="px-3 py-2 font-semibold text-slate-900">
                          {log.action}
                        </td>
                        <td className="px-3 py-2 tabular-nums text-slate-700">
                          {log.studyId ?? "—"}
                        </td>
                        <td className="px-3 py-2 text-slate-700">
                          {log.actorRole ?? "system"}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => setExpandedAuditId(open ? null : log.id)}
                            className="cursor-pointer rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                          >
                            {open ? copy.audit.hide : copy.audit.inspect}
                          </button>
                        </td>
                      </tr>
                      {open && (
                        <tr className="bg-slate-50/80">
                          <td colSpan={5} className="px-3 py-2.5">
                            <p className="text-[11px] font-semibold text-slate-600">
                              {copy.audit.metadataLabel}
                            </p>
                            <pre className="mt-1 overflow-x-auto rounded border border-slate-200 bg-white p-2 font-sans text-[11px] tabular-nums text-slate-800">
                              {JSON.stringify(log.metadata, null, 2)}
                            </pre>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {auditData && auditData.pagination.totalPages > 1 && (
          <div className="flex items-center justify-between pt-1 text-xs text-slate-600">
            <span className="tabular-nums">
              {copy.pagination.pageOf(
                auditData.pagination.page,
                auditData.pagination.totalPages,
                auditData.pagination.totalItems
              )}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={!auditData.pagination.hasPreviousPage}
                onClick={() => onAuditPageChange(auditData.pagination.page - 1)}
                className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1 font-semibold disabled:cursor-not-allowed disabled:opacity-50"
              >
                {copy.pagination.prev}
              </button>
              <button
                type="button"
                disabled={!auditData.pagination.hasNextPage}
                onClick={() => onAuditPageChange(auditData.pagination.page + 1)}
                className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1 font-semibold disabled:cursor-not-allowed disabled:opacity-50"
              >
                {copy.pagination.next}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Patient Drill-Down Modal / Drawer */}
      {drawerOpen && selectedPatientId && (
        <div
          id="admin-ai-patient-drawer"
          role="dialog"
          aria-modal="true"
          aria-labelledby="admin-ai-drawer-title"
          className="fixed inset-0 z-50 flex justify-end bg-slate-900/40"
        >
          <div className="flex h-full w-full max-w-2xl flex-col overflow-y-auto bg-white p-5 shadow-xl sm:p-6">
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 pb-4">
              <div>
                <h3 id="admin-ai-drawer-title" className="text-base font-bold text-slate-900">
                  {t.drawerTitle}:{" "}
                  <span className="tabular-nums text-teal-800">
                    {patientDetail?.studyId ?? selectedStudyId ?? "—"}
                  </span>
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">{t.drawerSubtitle}</p>
              </div>
              <button
                type="button"
                id="admin-ai-drawer-close"
                onClick={onClosePatientDetail}
                className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
              >
                {t.drawerClose}
              </button>
            </div>

            {patientDetailLoading && !patientDetail ? (
              <p className="mt-6 text-xs text-slate-500">{t.drawerLoading}</p>
            ) : patientDetail ? (
              <div className="mt-4 space-y-5">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                    <p className="text-[11px] text-slate-500">{t.thRuns}</p>
                    <p className="mt-0.5 text-lg font-bold tabular-nums text-slate-900">
                      {patientDetail.summary.runCount}
                    </p>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                    <p className="text-[11px] text-slate-500">{t.thAccuracy}</p>
                    <p className="mt-0.5 text-lg font-bold tabular-nums text-teal-800">
                      {formatPct(patientDetail.summary.accuracyRate)}
                    </p>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                    <p className="text-[11px] text-slate-500">{t.thEdits}</p>
                    <p className="mt-0.5 text-lg font-bold tabular-nums text-slate-900">
                      {patientDetail.summary.totalEdits}
                    </p>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                    <p className="text-[11px] text-slate-500">{t.thMean}</p>
                    <p className="mt-0.5 text-lg font-bold tabular-nums text-slate-900">
                      {formatMs(patientDetail.summary.avgTotalDurationMs)}
                    </p>
                  </div>
                </div>

                <div>
                  <button
                    type="button"
                    onClick={() => {
                      onAuditScopeChange("selected");
                      onClosePatientDetail();
                    }}
                    className="cursor-pointer rounded-lg border border-teal-700 bg-teal-50 px-3 py-1.5 text-xs font-semibold text-teal-800 hover:bg-teal-100"
                  >
                    {t.drawerScopeAudit}
                  </button>
                </div>

                <div>
                  <h4 className="text-xs font-bold text-slate-900">{t.drawerRunsHeading}</h4>
                  <div className="mt-2 space-y-2">
                    {patientDetail.runs.map((run) => (
                      <div
                        key={run.runId}
                        className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 text-xs tabular-nums"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-slate-900">
                            {run.engine} / {run.modelName ?? "default"}
                          </span>
                          <span className="text-[11px] text-slate-600">{run.status}</span>
                        </div>
                        <p className="mt-1 text-[11px] text-slate-600">
                          OCR {formatMs(run.ocrDurationMs)} · de-ID {formatMs(run.deidDurationMs)} ·
                          AI {formatMs(run.aiExtractionDurationMs)} · Total{" "}
                          {formatMs(run.totalDurationMs)}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>

                <div>
                  <h4 className="text-xs font-bold text-slate-900">{t.drawerEditsHeading}</h4>
                  {patientDetail.fieldEdits.length === 0 ? (
                    <p className="mt-1 text-xs text-slate-500">{t.drawerNoEdits}</p>
                  ) : (
                    <div className="mt-2 overflow-x-auto rounded-lg border border-slate-200">
                      <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                        <thead className="bg-slate-50 text-[11px] font-semibold text-slate-600">
                          <tr>
                            <th className="px-2.5 py-1.5">Code</th>
                            <th className="px-2.5 py-1.5">Section</th>
                            <th className="px-2.5 py-1.5">Kind</th>
                            <th className="px-2.5 py-1.5">Source</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {patientDetail.fieldEdits.slice(0, 25).map((edit) => (
                            <tr key={edit.id}>
                              <td className="px-2.5 py-1.5 font-semibold text-slate-900">
                                {edit.fieldCode}
                              </td>
                              <td className="px-2.5 py-1.5 text-slate-600">{edit.fieldSection}</td>
                              <td className="px-2.5 py-1.5 text-slate-700">{edit.editKind}</td>
                              <td className="px-2.5 py-1.5 text-slate-600">{edit.editSource}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                <div>
                  <h4 className="text-xs font-bold text-slate-900">{t.drawerAuditHeading}</h4>
                  {patientDetail.auditLogs.length === 0 ? (
                    <p className="mt-1 text-xs text-slate-500">{t.drawerNoAudit}</p>
                  ) : (
                    <div className="mt-2 space-y-1.5">
                      {patientDetail.auditLogs.slice(0, 20).map((ev) => (
                        <div
                          key={ev.id}
                          className="flex items-center justify-between gap-2 rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px]"
                        >
                          <span className="font-semibold text-slate-800">{ev.action}</span>
                          <span className="tabular-nums text-slate-500">
                            {new Date(ev.createdAt).toLocaleString()}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}

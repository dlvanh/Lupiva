"use client";

import React from "react";
import type {
  EditHistogramBucket,
  FieldHotspot,
  LatencyDistribution,
  TrendBucket,
} from "@/lib/aiAnalytics";
import type { AdminCopy } from "./adminTranslations";

export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)} ms`;
}

export function formatPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

export function StageLatencyCharts({
  stageLatencies,
  copy,
}: {
  stageLatencies: {
    ocr: LatencyDistribution;
    deid: LatencyDistribution;
    aiExtraction: LatencyDistribution;
    total: LatencyDistribution;
  };
  copy: AdminCopy;
}) {
  const ocrMean = stageLatencies.ocr.mean ?? 0;
  const deidMean = stageLatencies.deid.mean ?? 0;
  const aiMean = stageLatencies.aiExtraction.mean ?? 0;
  const totalMean = Math.max(
    stageLatencies.total.mean ?? 0,
    ocrMean + deidMean + aiMean
  );
  const overhead = Math.max(0, totalMean - (ocrMean + deidMean + aiMean));

  const segments = [
    { label: copy.aiPerformance.stageOcr, value: ocrMean, color: "#0284c7" },
    { label: copy.aiPerformance.stageDeid, value: deidMean, color: "#4f46e5" },
    { label: copy.aiPerformance.stageAiExtraction, value: aiMean, color: "#0f766e" },
    { label: "Bundle / I/O", value: overhead, color: "#94a3b8" },
  ];

  const stages = [
    { key: "ocr", label: copy.aiPerformance.stageOcr, dist: stageLatencies.ocr, color: "#0284c7" },
    { key: "deid", label: copy.aiPerformance.stageDeid, dist: stageLatencies.deid, color: "#4f46e5" },
    { key: "ai", label: copy.aiPerformance.stageAiExtraction, dist: stageLatencies.aiExtraction, color: "#0f766e" },
    { key: "total", label: copy.aiPerformance.stageTotal, dist: stageLatencies.total, color: "#334155" },
  ];

  const maxWhisker = Math.max(
    1,
    ...stages.map((s) => s.dist.p95 ?? s.dist.max ?? 0)
  );

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {/* Stacked Stage Mean Bar */}
      <div className="rounded-xl border border-slate-200 bg-slate-50/50 p-4">
        <p className="text-xs font-semibold text-slate-800">
          {copy.aiPerformance.stackedShareTitle}
        </p>
        <p className="mt-0.5 text-[11px] tabular-nums text-slate-500">
          {copy.aiPerformance.thMean}: {formatMs(totalMean > 0 ? totalMean : null)}
        </p>

        <div className="mt-3">
          <svg
            viewBox="0 0 440 44"
            className="h-11 w-full"
            role="img"
            aria-label={copy.aiPerformance.stackedShareTitle}
          >
            <rect x="0" y="8" width="440" height="24" rx="6" fill="#e2e8f0" />
            {totalMean > 0 &&
              (() => {
                let offsetX = 0;
                return segments.map((seg) => {
                  const width = (seg.value / totalMean) * 440;
                  const x = offsetX;
                  offsetX += width;
                  if (width <= 0.5) return null;
                  return (
                    <rect
                      key={seg.label}
                      x={x}
                      y="8"
                      width={width}
                      height="24"
                      fill={seg.color}
                    >
                      <title>{`${seg.label}: ${formatMs(seg.value)}`}</title>
                    </rect>
                  );
                });
              })()}
          </svg>
        </div>

        <div className="mt-2 flex flex-wrap gap-3 text-[11px] text-slate-700">
          {segments.map((seg) => (
            <span key={seg.label} className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 rounded-xs"
                style={{ backgroundColor: seg.color }}
              />
              <span>{seg.label}:</span>
              <strong className="tabular-nums">{formatMs(seg.value)}</strong>
            </span>
          ))}
        </div>
      </div>

      {/* Whisker / IQR Range Chart */}
      <div className="rounded-xl border border-slate-200 bg-slate-50/50 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-semibold text-slate-800">
            {copy.aiPerformance.whiskerTitle}
          </p>
          <span className="text-[11px] text-slate-500">
            {copy.aiPerformance.whiskerLegend}
          </span>
        </div>

        <div className="mt-2">
          <svg
            viewBox="0 0 480 140"
            className="h-36 w-full"
            role="img"
            aria-label={copy.aiPerformance.whiskerTitle}
          >
            {stages.map((stage, idx) => {
              const y = 20 + idx * 30;
              const chartLeft = 128;
              const chartWidth = 310;
              const scale = (v: number | null) =>
                v === null ? chartLeft : chartLeft + (Math.min(v, maxWhisker) / maxWhisker) * chartWidth;

              const xMin = scale(stage.dist.min);
              const xQ1 = scale(stage.dist.q1 ?? stage.dist.min);
              const xP50 = scale(stage.dist.p50);
              const xQ3 = scale(stage.dist.q3 ?? stage.dist.p50);
              const xP95 = scale(stage.dist.p95 ?? stage.dist.max);

              return (
                <g key={stage.key}>
                  <text
                    x="0"
                    y={y + 4}
                    fontSize="11"
                    fill="#334155"
                    className="font-sans font-medium"
                  >
                    {stage.label}
                  </text>
                  <line
                    x1={chartLeft}
                    y1={y}
                    x2={chartLeft + chartWidth}
                    y2={y}
                    stroke="#e2e8f0"
                    strokeWidth="1"
                  />
                  {stage.dist.count > 0 && (
                    <>
                      <line
                        x1={xMin}
                        y1={y}
                        x2={xP95}
                        y2={y}
                        stroke={stage.color}
                        strokeWidth="2"
                      />
                      <line
                        x1={xMin}
                        y1={y - 5}
                        x2={xMin}
                        y2={y + 5}
                        stroke={stage.color}
                        strokeWidth="2"
                      />
                      <line
                        x1={xP95}
                        y1={y - 5}
                        x2={xP95}
                        y2={y + 5}
                        stroke={stage.color}
                        strokeWidth="2"
                      />
                      <rect
                        x={xQ1}
                        y={y - 7}
                        width={Math.max(4, xQ3 - xQ1)}
                        height="14"
                        rx="3"
                        fill={stage.color}
                        fillOpacity="0.22"
                        stroke={stage.color}
                        strokeWidth="1.5"
                      />
                      <line
                        x1={xP50}
                        y1={y - 8}
                        x2={xP50}
                        y2={y + 8}
                        stroke="#0f172a"
                        strokeWidth="2"
                      />
                      <text
                        x={chartLeft + chartWidth + 6}
                        y={y + 4}
                        fontSize="10"
                        fill="#475569"
                        className="font-sans tabular-nums"
                      >
                        {formatMs(stage.dist.p50)}
                      </text>
                    </>
                  )}
                </g>
              );
            })}
          </svg>
        </div>
      </div>
    </div>
  );
}

export function AccuracyTrendChart({
  daily,
  weekly,
  granularity,
  onGranularityChange,
  copy,
}: {
  daily: TrendBucket[];
  weekly: TrendBucket[];
  granularity: "daily" | "weekly";
  onGranularityChange: (g: "daily" | "weekly") => void;
  copy: AdminCopy;
}) {
  const buckets = granularity === "daily" ? daily : weekly;
  const width = 460;
  const height = 180;
  const padL = 36;
  const padR = 16;
  const padT = 16;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const toPoints = (getter: (b: TrendBucket) => number | null) =>
    buckets
      .map((b, i) => {
        const val = getter(b);
        if (val === null) return null;
        const x =
          buckets.length <= 1
            ? padL + plotW / 2
            : padL + (i / (buckets.length - 1)) * plotW;
        const clamped = Math.max(0, Math.min(1, val));
        const y = padT + (1 - clamped) * plotH;
        return { x, y, val, period: b.period };
      })
      .filter((p): p is { x: number; y: number; val: number; period: string } => p !== null);

  const accPoints = toPoints((b) => b.accuracyRate);
  const editPoints = toPoints((b) => b.editRate);

  const polylineStr = (pts: Array<{ x: number; y: number }>) =>
    pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-bold text-slate-900">
          {copy.aiPerformance.trendsTitle}
        </h3>
        <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => onGranularityChange("daily")}
            className={`cursor-pointer rounded-md px-2 py-0.5 font-semibold ${
              granularity === "daily"
                ? "bg-teal-700 text-white"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            {copy.aiPerformance.trendsDaily}
          </button>
          <button
            type="button"
            onClick={() => onGranularityChange("weekly")}
            className={`cursor-pointer rounded-md px-2 py-0.5 font-semibold ${
              granularity === "weekly"
                ? "bg-teal-700 text-white"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            {copy.aiPerformance.trendsWeekly}
          </button>
        </div>
      </div>

      {buckets.length === 0 ? (
        <p className="mt-6 text-center text-xs text-slate-500">
          {copy.aiPerformance.trendsEmpty}
        </p>
      ) : (
        <>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="mt-3 h-44 w-full"
            role="img"
            aria-label={copy.aiPerformance.trendsTitle}
          >
            {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
              const y = padT + (1 - tick) * plotH;
              return (
                <g key={tick}>
                  <line
                    x1={padL}
                    y1={y}
                    x2={width - padR}
                    y2={y}
                    stroke="#e2e8f0"
                    strokeDasharray="3 3"
                  />
                  <text
                    x={padL - 6}
                    y={y + 3}
                    textAnchor="end"
                    fontSize="10"
                    fill="#64748b"
                    className="font-sans tabular-nums"
                  >
                    {`${Math.round(tick * 100)}%`}
                  </text>
                </g>
              );
            })}

            {accPoints.length >= 2 && (
              <polyline
                fill="none"
                stroke="#0f766e"
                strokeWidth="2.2"
                points={polylineStr(accPoints)}
              />
            )}
            {editPoints.length >= 2 && (
              <polyline
                fill="none"
                stroke="#d97706"
                strokeWidth="2"
                strokeDasharray="4 2"
                points={polylineStr(editPoints)}
              />
            )}

            {accPoints.map((p) => (
              <circle
                key={`acc-${p.period}`}
                cx={p.x}
                cy={p.y}
                r="3.5"
                fill="#0f766e"
              >
                <title>{`${p.period}: ${formatPct(p.val)}`}</title>
              </circle>
            ))}
            {editPoints.map((p) => (
              <circle
                key={`edit-${p.period}`}
                cx={p.x}
                cy={p.y}
                r="3"
                fill="#d97706"
              >
                <title>{`${p.period}: ${formatPct(p.val)}`}</title>
              </circle>
            ))}

            {buckets.map((b, i) => {
              if (
                buckets.length > 6 &&
                i !== 0 &&
                i !== buckets.length - 1 &&
                i % Math.ceil(buckets.length / 4) !== 0
              ) {
                return null;
              }
              const x =
                buckets.length <= 1
                  ? padL + plotW / 2
                  : padL + (i / (buckets.length - 1)) * plotW;
              return (
                <text
                  key={b.period}
                  x={x}
                  y={height - 8}
                  textAnchor="middle"
                  fontSize="10"
                  fill="#64748b"
                  className="font-sans tabular-nums"
                >
                  {b.period.slice(-5)}
                </text>
              );
            })}
          </svg>
          <div className="mt-1 flex flex-wrap gap-4 text-[11px] text-slate-600">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-3 rounded-xs bg-teal-700" aria-hidden="true" />
              {copy.aiPerformance.trendsAccuracyLabel}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-3 rounded-xs bg-amber-600" aria-hidden="true" />
              {copy.aiPerformance.trendsEditRateLabel}
            </span>
          </div>
        </>
      )}
    </div>
  );
}

export function EditHistogramChart({
  histogram,
  copy,
}: {
  histogram: EditHistogramBucket[];
  copy: AdminCopy;
}) {
  const maxCount = Math.max(1, ...histogram.map((h) => h.count));
  const total = histogram.reduce((sum, h) => sum + h.count, 0);

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <h3 className="text-xs font-bold text-slate-900">
        {copy.aiPerformance.histogramTitle}
      </h3>
      <p className="mt-0.5 text-[11px] text-slate-500">
        {copy.aiPerformance.histogramSubtitle}
      </p>

      <svg
        viewBox="0 0 420 160"
        className="mt-3 h-40 w-full"
        role="img"
        aria-label={copy.aiPerformance.histogramTitle}
      >
        {histogram.map((item, idx) => {
          const barW = 48;
          const gap = 28;
          const x = 32 + idx * (barW + gap);
          const barH = (item.count / maxCount) * 98;
          const y = 126 - barH;
          const pct = total > 0 ? Math.round((item.count / total) * 100) : 0;
          return (
            <g key={item.bucket}>
              <rect
                x={x}
                y={y}
                width={barW}
                height={Math.max(2, barH)}
                rx="4"
                fill={item.bucket === "0" ? "#0f766e" : item.bucket === "11+" ? "#e11d48" : "#0284c7"}
              >
                <title>{`${item.bucket}: ${item.count} (${pct}%)`}</title>
              </rect>
              <text
                x={x + barW / 2}
                y={y - 5}
                textAnchor="middle"
                fontSize="10"
                fill="#0f172a"
                className="font-sans font-semibold tabular-nums"
              >
                {item.count}
              </text>
              <text
                x={x + barW / 2}
                y="144"
                textAnchor="middle"
                fontSize="11"
                fill="#475569"
                className="font-sans font-medium tabular-nums"
              >
                {item.bucket}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function FieldHotspotsChart({
  hotspots,
  copy,
}: {
  hotspots: FieldHotspot[];
  copy: AdminCopy;
}) {
  const top = hotspots.slice(0, 8);
  const maxEdits = Math.max(1, ...top.map((h) => h.editCount));

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <h3 className="text-xs font-bold text-slate-900">
        {copy.aiPerformance.hotspotsTitle}
      </h3>
      <p className="mt-0.5 text-[11px] text-slate-500">
        {copy.aiPerformance.hotspotsSubtitle}
      </p>

      {top.length === 0 ? (
        <p className="mt-6 text-center text-xs text-slate-500">
          {copy.aiPerformance.hotspotsEmpty}
        </p>
      ) : (
        <div className="mt-3 space-y-2.5">
          {top.map((item) => {
            const widthPct = Math.max(4, Math.round((item.editCount / maxEdits) * 100));
            return (
              <div key={`${item.fieldSection}-${item.fieldCode}`} className="text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-semibold text-slate-800">
                    {item.fieldCode}{" "}
                    <span className="font-normal text-slate-500">
                      ({item.fieldSection})
                    </span>
                  </span>
                  <span className="shrink-0 tabular-nums text-[11px] font-semibold text-slate-700">
                    {item.editCount}
                  </span>
                </div>
                <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-slate-100">
                  <div
                    className="h-full rounded-full bg-indigo-600"
                    style={{ width: `${widthPct}%` }}
                  />
                </div>
                <div className="mt-0.5 flex flex-wrap gap-2 text-[10px] tabular-nums text-slate-500">
                  {item.correctedCount > 0 && (
                    <span>
                      {copy.aiPerformance.hotspotCorrected}: {item.correctedCount}
                    </span>
                  )}
                  {item.manualCrfCount > 0 && (
                    <span>
                      {copy.aiPerformance.hotspotManualCrf}: {item.manualCrfCount}
                    </span>
                  )}
                  {item.manualEntryCount > 0 && (
                    <span>
                      {copy.aiPerformance.hotspotManualEntry}: {item.manualEntryCount}
                    </span>
                  )}
                  {item.overriddenCount > 0 && (
                    <span>
                      {copy.aiPerformance.hotspotOverridden}: {item.overriddenCount}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

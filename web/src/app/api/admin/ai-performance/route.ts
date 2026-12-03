import { NextResponse } from "next/server";
import { ADMIN_NO_STORE_HEADERS, adminErrorResponse } from "@/lib/adminHttp";
import {
  adminAiPerformanceQuerySchema,
  aiPerformanceToCsv,
  queryAdminAiPerformance,
} from "@/lib/aiAnalytics";
import { requireAuth } from "@/lib/auth";

export async function GET(request: Request) {
  try {
    const user = await requireAuth(["admin"]);
    const url = new URL(request.url);
    const parsed = adminAiPerformanceQuerySchema.safeParse(
      Object.fromEntries(url.searchParams.entries())
    );
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid AI performance query." },
        { status: 400, headers: ADMIN_NO_STORE_HEADERS }
      );
    }

    const result = await queryAdminAiPerformance(parsed.data, {
      actorUserId: user.id,
    });

    if (parsed.data.format === "csv") {
      const csv = aiPerformanceToCsv(result.patients);
      return new NextResponse(csv, {
        status: 200,
        headers: {
          ...ADMIN_NO_STORE_HEADERS,
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="ai-performance.csv"',
        },
      });
    }

    return NextResponse.json(result, {
      status: 200,
      headers: ADMIN_NO_STORE_HEADERS,
    });
  } catch (error) {
    return adminErrorResponse(error, "Unable to load AI performance analytics.");
  }
}

import { NextResponse } from "next/server";
import { ADMIN_NO_STORE_HEADERS, adminErrorResponse } from "@/lib/adminHttp";
import { queryPatientAiPerformanceDetail } from "@/lib/aiAnalytics";
import { requireAuth } from "@/lib/auth";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ patientId: string }> }
) {
  try {
    await requireAuth(["admin"]);
    const { patientId } = await params;
    const result = await queryPatientAiPerformanceDetail(patientId);
    return NextResponse.json(result, {
      status: 200,
      headers: ADMIN_NO_STORE_HEADERS,
    });
  } catch (error) {
    return adminErrorResponse(error, "Unable to load patient AI performance details.");
  }
}

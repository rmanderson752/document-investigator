import { handleRetryComparison } from "@/lib/api/comparisons";
import { getDeps } from "@/lib/api/production";

export const maxDuration = 300;

export const POST = async (request: Request, { params }: { params: Promise<{ id: string }> }) => handleRetryComparison(request, (await params).id, getDeps());

import { handleAskComparison } from "@/lib/api/comparisons";
import { getDeps } from "@/lib/api/production";

export const maxDuration = 120;

export const POST = async (request: Request, { params }: { params: Promise<{ id: string }> }) => handleAskComparison(request, (await params).id, getDeps());

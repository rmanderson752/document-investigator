import { handleCreateComparison, handleListComparisons } from "@/lib/api/comparisons";
import { getDeps } from "@/lib/api/production";

export const maxDuration = 300;

export const GET = (request: Request) => handleListComparisons(request, getDeps());
export const POST = (request: Request) => handleCreateComparison(request, getDeps());

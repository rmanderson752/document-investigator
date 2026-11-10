import { handleDeleteComparison, handleGetComparison } from "@/lib/api/comparisons";
import { getDeps } from "@/lib/api/production";

type Context = { params: Promise<{ id: string }> };

export const GET = async (request: Request, { params }: Context) => handleGetComparison(request, (await params).id, getDeps());
export const DELETE = async (request: Request, { params }: Context) => handleDeleteComparison(request, (await params).id, getDeps());

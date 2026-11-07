import { handleDelete, handleGet } from "@/lib/api/documents";
import { getDeps } from "@/lib/api/production";

type Context = { params: Promise<{ id: string }> };

export const GET = async (request: Request, { params }: Context) => handleGet(request, (await params).id, getDeps());
export const DELETE = async (request: Request, { params }: Context) => handleDelete(request, (await params).id, getDeps());

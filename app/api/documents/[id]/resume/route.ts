import { handleResume } from "@/lib/api/documents";
import { getDeps } from "@/lib/api/production";

export const maxDuration = 300;

export const POST = async (request: Request, { params }: { params: Promise<{ id: string }> }) =>
  handleResume(request, (await params).id, getDeps());

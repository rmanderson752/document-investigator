import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { apiError, json } from "@/lib/api/deps";
import { authorizeUpload, UploadRefused } from "@/lib/api/documents";
import { getDeps } from "@/lib/api/production";

export async function POST(request: Request) {
  const deps = getDeps();
  const body = (await request.json()) as HandleUploadBody;
  try {
    const result = await handleUpload({
      request,
      body,
      onBeforeGenerateToken: (pathname) => authorizeUpload(request, pathname, deps),
      onUploadCompleted: async () => {},
    });
    return json(result);
  } catch (error) {
    if (error instanceof UploadRefused) return apiError("upload_refused", error.message, 403);
    console.error(JSON.stringify({ event: "upload_token_failed", message: (error as Error).message }));
    return apiError("upload_failed", "The upload couldn't start. Please try again.", 400);
  }
}

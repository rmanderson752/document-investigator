import { randomUUID } from "node:crypto";
import { readOwner, safeEqual, sessionCookie } from "@/lib/auth/session";
import { apiError, json, readJson, type ApiDeps } from "./deps";

export async function handleAccess(request: Request, deps: ApiDeps): Promise<Response> {
  const body = await readJson(request);
  const code = typeof body?.code === "string" ? body.code : "";
  if (!deps.accessCode || !deps.sessionSecret || !safeEqual(code, deps.accessCode)) {
    return apiError("wrong_code", "That access code isn't right.", 401);
  }
  const ownerId = readOwner(request, deps.sessionSecret) ?? randomUUID();
  return json({ ownerId }, 200, { "set-cookie": sessionCookie(ownerId, deps.sessionSecret, deps.secureCookies) });
}

export async function handleSession(request: Request, deps: ApiDeps): Promise<Response> {
  return json({ ownerId: readOwner(request, deps.sessionSecret) });
}

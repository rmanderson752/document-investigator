import { createHmac, timingSafeEqual } from "node:crypto";

const COOKIE_NAME = "session";
const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const sign = (ownerId: string, secret: string) => createHmac("sha256", secret).update(ownerId).digest("base64url");

export const safeEqual = (a: string, b: string) => {
  const left = Buffer.from(createHmac("sha256", "compare").update(a).digest());
  const right = Buffer.from(createHmac("sha256", "compare").update(b).digest());
  return timingSafeEqual(left, right);
};

export function readOwner(request: Request, secret: string): string | null {
  if (!secret) return null;
  const cookie = request.headers
    .get("cookie")
    ?.split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${COOKIE_NAME}=`));
  if (!cookie) return null;
  const [ownerId, signature] = cookie.slice(COOKIE_NAME.length + 1).split(".");
  if (!ownerId || !signature || !UUID.test(ownerId)) return null;
  return safeEqual(signature, sign(ownerId, secret)) ? ownerId : null;
}

export function sessionCookie(ownerId: string, secret: string, secure: boolean): string {
  const flags = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${ONE_YEAR_SECONDS}${secure ? "; Secure" : ""}`;
  return `${COOKIE_NAME}=${ownerId}.${sign(ownerId, secret)}; ${flags}`;
}

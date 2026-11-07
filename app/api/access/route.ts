import { handleAccess, handleSession } from "@/lib/api/access";
import { getDeps } from "@/lib/api/production";

export const POST = (request: Request) => handleAccess(request, getDeps());
export const GET = (request: Request) => handleSession(request, getDeps());

import { handleList, handleRegister } from "@/lib/api/documents";
import { getDeps } from "@/lib/api/production";

export const maxDuration = 300;

export const GET = (request: Request) => handleList(request, getDeps());
export const POST = (request: Request) => handleRegister(request, getDeps());

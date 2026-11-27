import { connection } from "next/server";
import { availableProviders } from "@/lib/server/models";
import { DEFAULT_MODEL } from "@/lib/providers";

export async function GET() {
  await connection();
  return Response.json({ providers: await availableProviders(), default: DEFAULT_MODEL });
}

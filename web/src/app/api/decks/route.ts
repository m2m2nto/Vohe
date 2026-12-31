import { UNAUTHORIZED, catalogBody } from "@/lib/api";
import { listDecks } from "@/lib/db";
import { apiUser } from "@/lib/session";

export const dynamic = "force-dynamic";

/** The catalog the iOS app browses. `version` drives its update badge. */
export async function GET(request: Request) {
  if (!(await apiUser(request))) return UNAUTHORIZED();

  return Response.json(catalogBody(await listDecks()));
}

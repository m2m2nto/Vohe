import {
  UNAUTHORIZED,
  jsonError,
  parseStatusBody,
  statusBody,
} from "@/lib/api";
import { getDeck, proposalStatuses } from "@/lib/db";
import { apiUser } from "@/lib/session";

export const dynamic = "force-dynamic";

/**
 * What became of the words the app sent, so a rejected one stops waiting there.
 * It answers only about words the caller already names: the queue itself, and
 * who sent what, stay invisible. A POST because the question needs a body.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!(await apiUser(request))) return UNAUTHORIZED();

  const { id } = await params;
  const deckId = Number(id);
  if (!Number.isInteger(deckId)) return jsonError(404, "No such dictionary.");

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "Body is not valid JSON.");
  }
  const parsed = parseStatusBody(body);
  if ("error" in parsed) return jsonError(400, parsed.error);

  // Statuses before the version: an approval landing in between is then reported
  // as still pending rather than as approved in a version that lacks it.
  const statuses = await proposalStatuses(deckId, parsed.pairs);
  const deck = await getDeck(deckId);
  if (!deck) return jsonError(404, "No such dictionary.");

  return Response.json(statusBody(deck, statuses));
}

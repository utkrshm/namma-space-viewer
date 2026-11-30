// POST /api/edit with the header `X-Edit-Key: <key>`: 204 when the key is the EDIT_TOKEN secret
// (Pages > gausswalk > Settings > Variables and Secrets), 401 otherwise. The page (src/edit-mode.ts)
// turns edit mode on only after a 204. Any request that changes the scene's data must check the
// key the same way (isEditor below).

interface Env {
  EDIT_TOKEN?: string;
}

const noStore = { "Cache-Control": "no-store" };

/** Constant-time comparison of the request's key with the secret (no secret: nobody edits). */
export async function isEditor(request: Request, env: Env): Promise<boolean> {
  const given = request.headers.get("X-Edit-Key") ?? "";
  const secret = env.EDIT_TOKEN ?? "";
  if (!given || !secret) return false;
  // Hash both so the comparison has a fixed length and never short-circuits.
  const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [a, b] = await Promise.all([digest(given), digest(secret)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (request.headers.get("origin") && request.headers.get("origin") !== new URL(request.url).origin) {
    return new Response(null, { status: 403, headers: noStore });
  }
  return new Response(null, { status: (await isEditor(request, env)) ? 204 : 401, headers: noStore });
};

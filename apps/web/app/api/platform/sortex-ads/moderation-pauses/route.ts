import { authenticatedApiFetch } from "@/lib/auth/server";

export async function GET(request: Request) {
  const upstream = await authenticatedApiFetch("/sortex-ads/moderation-pauses", {
    method: "GET",
    signal: request.signal,
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
    },
  });
}

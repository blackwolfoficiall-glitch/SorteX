import { resolveApiUpstream } from "@/lib/api-upstream";
import { apiFetch } from "@/lib/auth/server";
import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";

const cacheControl = { "Cache-Control": "private, no-store" };

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const campaign = await apiFetch(`/public/campaigns/${encodeURIComponent(slug)}`);
  const legacyBlocked = campaign.ok && ((await campaign.json()) as { publicationBlocked?: boolean }).publicationBlocked === true;
  if (legacyBlocked || !campaign.ok) {
    return new Response("Campanha indisponível", {
      status: legacyBlocked || campaign.status === 404 || campaign.status === 410 ? 404 : 503,
      headers: cacheControl,
    });
  }

  const url = new URL(request.url);
  const ref = url.searchParams.get("ref");
  const visitor = url.searchParams.get("v") || randomUUID();
  const landingPage = `/campanha/${encodeURIComponent(slug)}`;
  if (ref) {
    void fetch(`${resolveApiUpstream()}/affiliate-links/track`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "user-agent": request.headers.get("user-agent") ?? "" },
      body: JSON.stringify({ code: ref, visitorId: visitor, landingPage, referrer: request.headers.get("referer") }),
    }).catch(() => undefined);
  }
  const response = NextResponse.redirect(new URL(landingPage, request.url), {
    headers: cacheControl,
  });
  if (ref) response.cookies.set("sortex_ref", ref.toUpperCase(), {
    httpOnly: false, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 30 * 86400, path: "/",
  });
  response.cookies.set("sortex_visitor", visitor, {
    httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 365 * 86400, path: "/",
  });
  return response;
}

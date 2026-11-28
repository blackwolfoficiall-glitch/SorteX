import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { ACCESS_COOKIE, REFRESH_COOKIE } from "@/lib/auth/server";
import { resolveApiUpstream } from "@/lib/api-upstream";

function unavailableCampaign(request: NextRequest, status = 404) {
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow, noarchive"><title>Campanha indisponível</title><meta property="og:title" content="Campanha indisponível"><meta property="og:description" content="Esta campanha não está disponível no momento."><meta name="twitter:card" content="summary"></head><body><main><h1>Campanha indisponível</h1><p>Esta campanha não está disponível no momento.</p></main></body></html>`;
  return new NextResponse(request.method === "HEAD" ? null : html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Robots-Tag": "noindex, nofollow, noarchive",
      "Cache-Control": "private, no-store, max-age=0",
      "CDN-Cache-Control": "no-store",
      "Netlify-CDN-Cache-Control": "no-store",
    },
  });
}

async function publicCampaign(request: NextRequest, slug: string) {
  try {
    // The configured API is the only origin; the pathname contributes
    // only an encoded campaign slug, never an origin or query.
    const upstream = await fetch(
      `${resolveApiUpstream()}/public/campaigns/${encodeURIComponent(decodeURIComponent(slug))}`,
      { cache: "no-store", signal: AbortSignal.timeout(10000) },
    );
    if (upstream.status === 404 || upstream.status === 410) return unavailableCampaign(request);
    if (!upstream.ok) return unavailableCampaign(request, 503);
    const result: { publicationBlocked?: boolean } = await upstream.json();
    if (result.publicationBlocked === true) return unavailableCampaign(request);
    return NextResponse.next();
  } catch {
    return unavailableCampaign(request, 503);
  }
}

export function proxy(request: NextRequest) {
  const campaignPath = /^\/campanha\/([^/]+)\/?$/u.exec(request.nextUrl.pathname);
  if (campaignPath) return publicCampaign(request, campaignPath[1]);
  const isAdminPublicRoute =
    request.nextUrl.pathname === "/admin/login" ||
    request.nextUrl.pathname.startsWith("/admin/convite/");
  if (isAdminPublicRoute) return NextResponse.next();

  const authenticated = Boolean(
    request.cookies.get(ACCESS_COOKIE)?.value ||
    request.cookies.get(REFRESH_COOKIE)?.value,
  );

  if (!authenticated) {
    const loginUrl = new URL(
      request.nextUrl.pathname.startsWith("/admin")
        ? "/admin/login"
        : "/login",
      request.url,
    );
    loginUrl.searchParams.set(
      "next",
      `${request.nextUrl.pathname}${request.nextUrl.search}`,
    );
    return NextResponse.redirect(loginUrl);
  }

  const response = NextResponse.next();
  response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export const config = {
  matcher: [
    "/campanha/:slug",
    "/perfil/:path*",
    "/comprador/:path*",
    "/dashboard/:path*",
    "/criar/:path*",
    "/organizador/:path*",
    "/admin/:path*",
  ],
};

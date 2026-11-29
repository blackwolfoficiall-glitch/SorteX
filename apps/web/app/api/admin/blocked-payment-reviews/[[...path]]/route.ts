import { authenticatedApiFetch } from "@/lib/auth/server";

async function proxy(
  request: Request,
  { params }: { params: Promise<{ path?: string[] }> },
) {
  const p = (await params).path ?? [];
  const id = /^[a-zA-Z0-9_-]{1,80}$/;
  const known =
    request.method === "GET"
      ? p.length === 0 ||
        (p.length === 1 && p[0] === "export.csv") ||
        (p.length === 2 && id.test(p[0]) && p[1] === "history")
      : request.method === "PATCH" && p.length === 1 && id.test(p[0]);
  if (!known)
    return Response.json({ message: "Rota desconhecida." }, { status: 404 });
  const suffix = p.length ? "/" + p.join("/") : "";
  const response = await authenticatedApiFetch(
    `/admin/blocked-payment-reviews${suffix}${new URL(request.url).search}`,
    request.method === "PATCH"
      ? {
          method: "PATCH",
          body: await request.text(),
          headers: { "Content-Type": "application/json" },
        }
      : { signal: request.signal },
  );
  const headers = new Headers({
    "Content-Type": response.headers.get("content-type") ?? "application/json",
    "Cache-Control": "private, no-store",
  });
  const disposition = response.headers.get("content-disposition");
  if (p[0] === "export.csv" && response.ok && disposition)
    headers.set("Content-Disposition", disposition);
  return new Response(response.body, { status: response.status, headers });
}
export const GET = proxy;
export const PATCH = proxy;

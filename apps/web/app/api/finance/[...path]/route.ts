import { legacyFinanceWriteResponse } from "@/lib/finance/legacy-action";
import { authenticatedApiFetch } from "@/lib/auth/server";
async function proxy(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const { path } = await params;
  const stopped = legacyFinanceWriteResponse(request.method, `/finance/${path.join("/")}`); if (stopped) return stopped;
  const query = new URL(request.url).search;
  const body = ["GET", "HEAD"].includes(request.method)
    ? undefined
    : await request.text();
  const response = await authenticatedApiFetch(
    `/finance/${path.join("/")}${query}`,
    {
      method: request.method,
      body: body || undefined,
      headers: body
        ? {
            "Content-Type":
              request.headers.get("content-type") ?? "application/json",
          }
        : undefined,
    },
  );
  const contentType =
    response.headers.get("content-type") ?? "application/json";
  return new Response(await response.text(), {
    status: response.status,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "private, no-store",
    },
  });
}
export const GET = proxy;
export const POST = proxy;

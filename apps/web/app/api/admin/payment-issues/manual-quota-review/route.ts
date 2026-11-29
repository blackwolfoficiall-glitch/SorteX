import { authenticatedApiFetch } from "@/lib/auth/server";

export async function GET(request: Request) {
  const page = new URL(request.url).searchParams.get("page") ?? "1";
  if (!/^\d{1,5}$/.test(page)) {
    return Response.json({ message: "Página inválida." }, { status: 400 });
  }
  const response = await authenticatedApiFetch(
    `/admin/payment-issues/manual-quota-review?page=${page}`,
    { method: "GET", signal: request.signal },
  );
  return new Response(await response.text(), {
    status: response.status,
    headers: {
      "Content-Type":
        response.headers.get("content-type") ?? "application/json",
      "Cache-Control": "private, no-store",
    },
  });
}

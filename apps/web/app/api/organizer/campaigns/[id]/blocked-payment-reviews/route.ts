import { authenticatedApiFetch } from "@/lib/auth/server";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const page = new URL(request.url).searchParams.get("page") ?? "1";
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || !/^\d{1,5}$/.test(page)) {
    return Response.json({ message: "Parâmetros inválidos." }, { status: 400 });
  }
  const response = await authenticatedApiFetch(
    `/payments/organizer/campaigns/${id}/blocked-payment-reviews?page=${page}`,
    { signal: request.signal },
  );
  return new Response(response.body, {
    status: response.status,
    headers: {
      "Content-Type":
        response.headers.get("content-type") ?? "application/json",
      "Cache-Control": "private, no-store",
    },
  });
}

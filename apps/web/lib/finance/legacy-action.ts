export function retiredFinanceAction(): Response {
  return Response.json({ message: unavailable }, {
    status: 410,
    headers: { "Cache-Control": "private, no-store" },
  });
}

const unavailable =
  "Esta ação não é feita pela SorteX. Pagamentos e reembolsos são tratados diretamente com o organizador e o gateway de pagamento.";

// Reject legacy custody writes before any proxy can forward to an older API.
export function legacyFinanceWriteResponse(method: string, path: string): Response | null {
  if (method === "GET" || method === "HEAD") return null;
  const canonical = path.replace(/^\/+|\/+$/g, "");
  if (
    /^(?:admin\/)?finance(?:\/|$)/.test(canonical) ||
    /^(?:affiliate\/payouts|admin\/affiliate-payouts\/[^/]+\/review|affiliates\/organizer\/commissions\/[^/]+\/(?:pay|release))$/.test(canonical)
  ) {
    return retiredFinanceAction();
  }
  return null;
}

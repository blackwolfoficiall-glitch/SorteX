"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

type HeartbeatState =
  | "DISABLED"
  | "CONFIGURATION_REQUIRED"
  | "WAITING"
  | "HEALTHY"
  | "STOPPED"
  | "FAILING";
type ReviewItem = {
  paymentId: string;
  purchaseId: string;
  reason: string;
  attempts: number;
  reservedTickets: number;
  overdue: boolean;
  expiresAt: string;
  createdAt: string;
  nextCheckAt: string;
  lastCheckedAt: string | null;
};
type Data = {
  heartbeat: {
    state: HeartbeatState;
    lastStartedAt?: string | null;
    lastCompletedAt?: string | null;
    lastFailedAt?: string | null;
  };
  manual: number;
  pending: number;
  overdue: number | null;
  page: number;
  pageSize: number;
  items: ReviewItem[];
};
const heartbeatMessage: Record<HeartbeatState, string> = {
  DISABLED: "Agendador de conferência desativado.",
  CONFIGURATION_REQUIRED:
    "Agendador não configurado corretamente. Revise o acionador da homologação.",
  WAITING: "Aguardando a primeira rodada do agendador.",
  HEALTHY: "Agendador de conferência operando.",
  STOPPED:
    "Agendador de conferência parado: sem batimento no prazo configurado.",
  FAILING: "O agendador responde, mas a última rodada não terminou.",
};
const reviewMessages: Record<string, string> = {
  GATEWAY_PENDING: "Gateway ainda sem resposta conclusiva",
  PAYMENT_NOT_LINKED: "Ordem não vinculada ao pedido",
  GATEWAY_LOOKUP_FAILED: "Falha na consulta ao gateway",
  GATEWAY_LOOKUP_UNAVAILABLE: "Consulta do gateway indisponível",
  GATEWAY_DATA_MISMATCH: "Dados da cobrança não conferem",
  EVIDENCE_PENDING: "Ainda não há prova do horário da aprovação",
  GATEWAY_REVIEW_REQUIRED: "Evidência inconclusiva",
  APPROVAL_WINDOW_UNCERTAIN: "Horário de aprovação não comprovado",
  APPROVED_WITHOUT_TICKET: "Pagamento aprovado sem título",
};
const brDate = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  dateStyle: "short",
  timeStyle: "short",
});
function formatTime(raw?: string | null) {
  const time = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(time) ? brDate.format(time) : "—";
}

export function PaymentReviewPanel({ compact = false }: { compact?: boolean }) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<number | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let running = false;
    async function refresh() {
      if (running || controller.signal.aborted) return;
      running = true;
      try {
        const response = await fetch(
          `/api/admin/payment-issues/manual-quota-review?page=${page}`,
          {
            cache: "no-store",
            signal: controller.signal,
          },
        );
        if (!response.ok) {
          if (!controller.signal.aborted) {
            setError(response.status);
            if (response.status === 401 || response.status === 403)
              setData(null);
          }
          return;
        }
        const result = (await response.json()) as Data;
        if (!controller.signal.aborted) {
          setData(result);
          setError(null);
        }
      } catch {
        if (!controller.signal.aborted) setError(503);
      } finally {
        running = false;
      }
    }
    void refresh();
    const interval = window.setInterval(refresh, 60_000);
    return () => {
      controller.abort();
      window.clearInterval(interval);
    };
  }, [page]);

  const privateFailure = error === 401 || error === 403;
  if (compact && (privateFailure || (!data && !error))) return null;
  const heartbeat = data?.heartbeat;
  const alert =
    heartbeat &&
    ["STOPPED", "FAILING", "CONFIGURATION_REQUIRED"].includes(heartbeat.state);
  return (
    <section
      className={
        compact
          ? "mx-6 mt-5 rounded-xl border p-4"
          : "mx-auto max-w-7xl space-y-5 p-6"
      }
    >
      {compact ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link
            href="/admin/pagamentos/cotas-em-analise"
            className="font-semibold underline"
          >
            Cotas em análise manual{data ? ` (${data.manual})` : ""}
          </Link>
          {heartbeat && (
            <p
              role={alert ? "alert" : "status"}
              className={
                alert ? "font-semibold text-amber-800" : "text-slate-600"
              }
            >
              {heartbeatMessage[heartbeat.state]}
            </p>
          )}
        </div>
      ) : (
        <>
          <Link href="/admin/pagamentos" className="underline">
            Voltar a Pagamentos
          </Link>
          <h1 className="text-2xl font-semibold">Cotas em análise manual</h1>
          <p className="text-slate-600">
            Cotas em reserva seguem indisponíveis até confirmação segura. Esta
            tela é de consulta, não autoriza devolução de dinheiro nem liberação
            de cotas.
          </p>
          {heartbeat && (
            <div
              className={
                alert
                  ? "rounded-xl border border-amber-300 bg-amber-50 p-4"
                  : "rounded-xl border p-4"
              }
            >
              <p role={alert ? "alert" : "status"} className="font-semibold">
                {heartbeatMessage[heartbeat.state]}
              </p>
              <p>
                Última rodada concluída: {formatTime(heartbeat.lastCompletedAt)}{" "}
                · horário de Brasília
              </p>
              {heartbeat.state === "FAILING" && (
                <p>Última falha: {formatTime(heartbeat.lastFailedAt)}</p>
              )}
            </div>
          )}
        </>
      )}
      {typeof data?.overdue === "number" && data.overdue > 0 && (
        <p role="alert" className="font-semibold text-amber-800">
          {data.overdue} {data.overdue === 1 ? "caso acima" : "casos acima"} do
          prazo de análise configurado.
        </p>
      )}
      {error && (
        <p role="alert" className="text-red-700">
          {privateFailure
            ? "Você não tem acesso à fila de pagamentos."
            : "Não foi possível consultar a fila e o batimento do agendador agora."}
        </p>
      )}
      {!compact &&
        !privateFailure &&
        (data ? (
          <>
            <p role="status">
              {data.manual} em análise manual · {data.pending} aguardando
              conferência automática
            </p>
            {data.items.length === 0 ? (
              <p>Nenhum item nesta página.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b">
                      <th className="p-2" scope="col">
                        Pedido
                      </th>
                      <th className="p-2" scope="col">
                        Motivo
                      </th>
                      <th className="p-2" scope="col">
                        Cotas reservadas
                      </th>
                      <th className="p-2" scope="col">
                        Limite da reserva
                      </th>
                      <th className="p-2" scope="col">
                        Próxima conferência
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((item) => (
                      <tr key={item.paymentId} className="border-b">
                        <td className="p-2">{item.purchaseId}</td>
                        <td className="p-2">
                          {reviewMessages[item.reason] ??
                            "Conferência necessária"}
                          {item.overdue && " · prazo de análise excedido"}
                        </td>
                        <td className="p-2">{item.reservedTickets}</td>
                        <td className="p-2">{formatTime(item.expiresAt)}</td>
                        <td className="p-2">{formatTime(item.nextCheckAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <nav
              className="flex flex-wrap items-center gap-4"
              aria-label="Página da fila de pagamentos"
            >
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage(page - 1)}
              >
                Anterior
              </button>
              <span>Página {data.page}</span>
              <button
                type="button"
                disabled={
                  data.page * data.pageSize >= data.manual || data.page !== page
                }
                onClick={() => setPage(page + 1)}
              >
                Próxima
              </button>
            </nav>
          </>
        ) : (
          !error && <p role="status">Consultando fila…</p>
        ))}
    </section>
  );
}

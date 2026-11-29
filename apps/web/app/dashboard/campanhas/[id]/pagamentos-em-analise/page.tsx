"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";

type Report = {
  campaign: string;
  page: number;
  pageSize: number;
  count: number;
  items: {
    purchaseId: string;
    phase: string;
    status: string;
    amount: string;
    currency: string;
    blockedAt: string | null;
  }[];
};
const br = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  dateStyle: "short",
});
const labels: Record<string, string> = {
  PENDING: "Pendente",
  IN_REVIEW: "Em análise",
  REVIEWED: "Análise concluída",
};

export default function Page() {
  const { id } = useParams<{ id: string }>();
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => {
    const stop = new AbortController();
    fetch(
      `/api/organizer/campaigns/${encodeURIComponent(id)}/blocked-payment-reviews?page=${page}`,
      { signal: stop.signal, cache: "no-store" },
    )
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = (await response.json()) as Report;
        if (!stop.signal.aborted) {
          setReport(data);
          setError("");
        }
      })
      .catch(() => {
        if (!stop.signal.aborted) {
          setReport(null);
          setError("O relatório desta campanha não está disponível.");
        }
      });
    return () => stop.abort();
  }, [id, page]);
  return (
    <section className="mx-auto max-w-5xl space-y-4 p-6">
      <Link href="/dashboard/campanhas" className="underline">
        Voltar a Campanhas
      </Link>
      <h1 className="text-2xl font-semibold">
        Pagamentos em análise por bloqueio
      </h1>
      <p>
        O pagamento acontece diretamente entre o participante e o organizador
        pelo gateway. A SorteX não retém, estorna ou repassa valores.
      </p>
      {!report && !error && <p role="status">Consultando pagamentos…</p>}
      {error && <p role="alert">{error}</p>}
      {report && (
        <>
          <h2 className="text-lg font-semibold">{report.campaign}</h2>
          {report.count === 0 && (
            <p>Nenhum pagamento identificado para análise.</p>
          )}
          {[
            ["PROVIDER_CLOSURE_REQUIRED", "Em análise por bloqueio"],
            [
              "CONFIRMED_REVIEW",
              "Já confirmados antes do bloqueio (sem alteração)",
            ],
          ].map(([phase, title]) => {
            const rows = report.items.filter((item) => item.phase === phase);
            if (!rows.length) return null;
            return (
              <section key={phase} className="space-y-2 rounded-lg border p-3">
                <h3 className="font-semibold">{title}</h3>
                <ul>
                  {rows.map((item, index) => (
                    <li
                      key={`${item.purchaseId}-${index}`}
                      className="border-b p-2"
                    >
                      Pedido {item.purchaseId} · {item.amount.replace(".", ",")}{" "}
                      {item.currency} · {labels[item.status] ?? item.status}
                      {item.blockedAt &&
                        ` · ${br.format(new Date(item.blockedAt))} (Brasília)`}
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
          <nav className="flex gap-4" aria-label="Página dos pagamentos">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage(page - 1)}
            >
              Anterior
            </button>
            <span>Página {report.page}</span>
            <button
              type="button"
              disabled={
                page !== report.page || page * report.pageSize >= report.count
              }
              onClick={() => setPage(page + 1)}
            >
              Próxima
            </button>
          </nav>
        </>
      )}
    </section>
  );
}

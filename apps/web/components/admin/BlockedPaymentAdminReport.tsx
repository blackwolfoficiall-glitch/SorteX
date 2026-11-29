"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useAuthorizedUser } from "@/components/auth/RoleGate";
import { hasAdminPermission } from "@/lib/admin/authorization";

type Phase = "PROVIDER_CLOSURE_REQUIRED" | "CONFIRMED_REVIEW";
type Status = "PENDING" | "IN_REVIEW" | "REVIEWED";
type Monetary = { amount: string; currency: string };
type Row = {
  paymentId: string;
  purchaseId: string;
  campaign: { id: string; title: string };
  phase: Phase;
  status: Status;
  blockedAt: string | null;
  overdue: boolean;
  daysInReview: number | null;
  revision: number;
} & Monetary;
type Report = {
  items: Row[];
  totals: ({ phase: Phase; count: number } & Monetary)[];
  page: number;
  pageSize: number;
  count: number;
  overdue: number | null;
  warningDays: number | null;
};
type Trace = {
  id: string;
  status: Status | null;
  actor: string;
  createdAt: string;
  note: string | null;
};
type ReviewHistory = { revision: number; status: Status; history: Trace[] };
const api = "/api/admin/blocked-payment-reviews";
const statuses: Record<Status, string> = {
  PENDING: "Pendente",
  IN_REVIEW: "Em análise",
  REVIEWED: "Análise concluída",
};
const phases: Record<Phase, string> = {
  PROVIDER_CLOSURE_REQUIRED: "Pagamentos em análise por bloqueio",
  CONFIRMED_REVIEW: "Já confirmados antes do bloqueio",
};
const br = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  dateStyle: "short",
  timeStyle: "short",
});

function amount(item: Monetary) {
  try {
    const format = new Intl.NumberFormat("pt-BR", {
      style: "currency",
      currency: item.currency,
    });
    // Intl consumes the decimal string without first rounding to binary float.
    const exactFormat = format.format as (value: string) => string;
    return exactFormat(item.amount);
  } catch {
    return `${item.amount.replace(".", ",")} ${item.currency}`;
  }
}

export function BlockedPaymentAdminReport() {
  const user = useAuthorizedUser();
  const edit =
    user &&
    hasAdminPermission(user, "FINANCE_READ") &&
    hasAdminPermission(user, "FINANCE_WRITE");
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const [updated, setUpdated] = useState(0);
  const [data, setData] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const [caseId, setCaseId] = useState<string | null>(null);

  useEffect(() => {
    const stop = new AbortController();
    const params = new URLSearchParams(query);
    params.set("page", String(page));
    fetch(`${api}?${params}`, { cache: "no-store", signal: stop.signal })
      .then(async (response) => {
        if (!response.ok)
          throw new Error("Não foi possível consultar o relatório.");
        const report = (await response.json()) as Report;
        if (!stop.signal.aborted) {
          setData(report);
          setError("");
        }
      })
      .catch(() => {
        if (!stop.signal.aborted) {
          setData(null);
          setError("Não foi possível consultar o relatório.");
        }
      });
    return () => stop.abort();
  }, [query, page, updated]);

  return (
    <section className="mx-auto max-w-7xl space-y-5 p-6">
      <Link href="/admin/pagamentos" className="underline">
        Voltar a Pagamentos
      </Link>
      <h1 className="text-2xl font-semibold">
        Pagamentos em análise por bloqueio
      </h1>
      <p>
        A SorteX bloqueia a emissão de títulos e o registro da venda; não retém
        dinheiro. O participante paga diretamente ao organizador pelo gateway.
      </p>
      <p>
        O bloqueio não altera pagamentos, cotas vendidas ou vendas já
        confirmadas.
      </p>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const next = new URLSearchParams();
          new FormData(event.currentTarget).forEach((value, key) => {
            if (typeof value === "string" && value.trim())
              next.set(key, value.trim());
          });
          setData(null);
          setPage(1);
          setCaseId(null);
          setQuery(next.toString());
          setUpdated((n) => n + 1);
        }}
      >
        <label>
          Identificador da campanha{" "}
          <input
            type="text"
            name="campaignId"
            maxLength={80}
            className="rounded border p-2"
          />
        </label>
        <label>
          Classificação{" "}
          <select name="phase" className="rounded border p-2">
            <option value="">Todas</option>
            {Object.entries(phases).map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Situação{" "}
          <select name="status" className="rounded border p-2">
            <option value="">Todas</option>
            {Object.entries(statuses).map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          De (Brasília){" "}
          <input type="date" name="from" className="rounded border p-2" />
        </label>
        <label>
          Até (Brasília){" "}
          <input type="date" name="to" className="rounded border p-2" />
        </label>
        <button type="submit" className="rounded border p-2">
          Filtrar
        </button>
      </form>
      {edit && (
        <a
          className="underline"
          href={`${api}/export.csv${query ? "?" + query : ""}`}
        >
          Exportar CSV
        </a>
      )}
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p role="status">Consultando relatório…</p>}
      {data && (
        <>
          <p role="status">
            {data.count}{" "}
            {data.count === 1 ? "registro encontrado" : "registros encontrados"}
            .
          </p>
          {!!data.overdue && (
            <p role="alert" className="font-semibold text-amber-800">
              {data.overdue} em análise há {data.warningDays} dias ou mais.
            </p>
          )}
          {Object.entries(phases).map(([phase, label]) => {
            const rows = data.items.filter((row) => row.phase === phase);
            const totals = data.totals.filter((row) => row.phase === phase);
            return (
              <section key={phase} className="space-y-3 rounded-lg border p-4">
                <h2 className="text-lg font-semibold">{label}</h2>
                {totals.map((total) => (
                  <p key={total.currency}>
                    {total.count} · {amount(total)} · valores de referência
                  </p>
                ))}
                {rows.length === 0 ? (
                  <p>Nenhum registro nesta página.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead>
                        <tr className="border-b">
                          <th className="p-2" scope="col">
                            Campanha / pedido
                          </th>
                          <th className="p-2" scope="col">
                            Valor informado
                          </th>
                          <th className="p-2" scope="col">
                            Situação
                          </th>
                          <th className="p-2" scope="col">
                            Registro da análise
                          </th>
                          <th className="p-2" scope="col">
                            Dias em análise
                          </th>
                          <th className="p-2" scope="col">
                            Histórico
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((row) => (
                          <tr key={row.paymentId} className="border-b">
                            <td className="p-2">
                              {row.campaign.title}{" "}
                              <small className="block">{row.purchaseId}</small>
                            </td>
                            <td className="p-2">{amount(row)}</td>
                            <td className="p-2">{statuses[row.status]}</td>
                            <td className="p-2">
                              {row.blockedAt
                                ? br.format(new Date(row.blockedAt))
                                : "Sem data comprovada"}
                            </td>
                            <td className="p-2">
                              {row.daysInReview ?? "—"}
                              {row.overdue ? " · prazo excedido" : ""}
                            </td>
                            <td className="p-2">
                              <button
                                type="button"
                                className="underline"
                                aria-expanded={caseId === row.paymentId}
                                onClick={() =>
                                  setCaseId(
                                    caseId === row.paymentId
                                      ? null
                                      : row.paymentId,
                                  )
                                }
                              >
                                Ver análise
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            );
          })}
          <nav
            className="flex flex-wrap items-center gap-4"
            aria-label="Página do relatório"
          >
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => {
                setPage(page - 1);
                setCaseId(null);
              }}
            >
              Anterior
            </button>
            <span>Página {data.page}</span>
            <button
              type="button"
              disabled={
                data.page !== page || page * data.pageSize >= data.count
              }
              onClick={() => {
                setPage(page + 1);
                setCaseId(null);
              }}
            >
              Próxima
            </button>
          </nav>
        </>
      )}
      {caseId && (
        <CaseHistory
          key={caseId}
          id={caseId}
          edit={!!edit}
          onSaved={() => setUpdated((n) => n + 1)}
        />
      )}
    </section>
  );
}

function CaseHistory({
  id,
  edit,
  onSaved,
}: {
  id: string;
  edit: boolean;
  onSaved: () => void;
}) {
  const [data, setData] = useState<ReviewHistory | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState<Status>("PENDING");
  const [note, setNote] = useState("");
  const [updated, setUpdated] = useState(0);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const stop = new AbortController();
    fetch(`${api}/${encodeURIComponent(id)}/history`, {
      cache: "no-store",
      signal: stop.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const current = (await response.json()) as ReviewHistory;
        if (!stop.signal.aborted) {
          setData(current);
          setStatus(current.status);
          setError("");
        }
      })
      .catch(() => {
        if (!stop.signal.aborted) {
          setData(null);
          setError("Não foi possível carregar o histórico.");
        }
      });
    return () => stop.abort();
  }, [id, updated]);
  async function save() {
    if (!data || saving) return;
    setSaving(true);
    try {
      const response = await fetch(`${api}/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status, note, revision: data.revision }),
      });
      if (!response.ok) {
        const error =
          response.status === 409
            ? "A análise mudou. Atualize o histórico e confira seu rascunho."
            : "Não foi possível registrar a análise.";
        setError(error);
        return;
      }
      setNote("");
      setUpdated((n) => n + 1);
      onSaved();
    } catch {
      setError("Não foi possível registrar a análise.");
    } finally {
      setSaving(false);
    }
  }
  return (
    <section
      className="space-y-3 rounded-lg border p-4"
      aria-label="Histórico da análise"
    >
      <h2 className="text-lg font-semibold">Histórico da análise</h2>
      {error && (
        <>
          <p role="alert">{error}</p>
          <button
            type="button"
            className="underline"
            onClick={() => setUpdated((n) => n + 1)}
          >
            Atualizar histórico
          </button>
        </>
      )}
      {data && (
        <>
          {data.history.length ? (
            <ol>
              {data.history.map((entry) => (
                <li key={entry.id} className="border-b p-2">
                  {br.format(new Date(entry.createdAt))} · {entry.actor}{" "}
                  {entry.status ? `· ${statuses[entry.status]}` : ""}
                  {entry.note && (
                    <p className="whitespace-pre-wrap">{entry.note}</p>
                  )}
                </li>
              ))}
            </ol>
          ) : (
            <p>Sem anotações operacionais.</p>
          )}
          {edit && (
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <p>
                Registre apenas observações informativas. Não inclua CPF,
                contato, código Pix ou credenciais. Esta análise não movimenta
                valores.
              </p>
              <label className="block">
                Situação{" "}
                <select
                  value={status}
                  onChange={(event) => setStatus(event.target.value as Status)}
                  className="rounded border p-2"
                >
                  {Object.entries(statuses).map(([v, label]) => (
                    <option key={v} value={v}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                Observação{" "}
                <textarea
                  maxLength={1000}
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  className="block w-full rounded border p-2"
                />
              </label>
              <button
                type="submit"
                className="rounded border p-2"
                disabled={saving || (status === data.status && !note.trim())}
              >
                Registrar análise
              </button>
            </form>
          )}
        </>
      )}
    </section>
  );
}

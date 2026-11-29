"use client";

import { useEffect, useState } from "react";

const channels = {
  META: "Meta",
  GOOGLE: "Google Ads",
  YOUTUBE: "YouTube",
  TIKTOK: "TikTok Ads",
};

type Row = {
  id: string;
  channel: keyof typeof channels;
  status: "PAUSED" | "MANUAL" | "FAILED" | "PENDING";
  attention: boolean;
  attempts?: number;
  ad: { name: string; campaign: { title: string } };
};

type Reply = { open: number; items: Row[]; workerEnabled?: boolean };

export function CampaignAdPausePanel({ admin = false }: { admin?: boolean }) {
  const [data, setData] = useState<Reply>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch(
      admin
        ? "/api/admin/campaign-ad-pauses"
        : "/api/platform/sortex-ads/moderation-pauses",
      { cache: "no-store", signal: controller.signal },
    )
      .then(async (response) => {
        if (!response.ok) throw new Error();
        setData((await response.json()) as Reply);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [admin]);

  return (
    <details open={Boolean(data?.open)} aria-label="Pausas de anúncios">
      <summary>
        Pausas de anúncios{data ? ` (${data.open} pendentes)` : ""}
      </summary>
      <p>
        Google Ads, YouTube e TikTok Ads precisam ser pausados no próprio
        gerenciador. Desbloquear a campanha não reativa anúncios.
      </p>
      {failed && <p role="status">Não foi possível consultar as pausas.</p>}
      {data?.workerEnabled === false && (
        <p>A pausa automática na Meta está desativada neste ambiente.</p>
      )}
      {data?.items.length === 0 && <p>Nenhum anúncio em análise.</p>}
      {!!data?.items.length && (
        <ul>
          {data.items.map((row) => (
            <li key={row.id}>
              <strong>{row.ad.campaign.title}</strong> · {row.ad.name} ·{" "}
              {channels[row.channel]}:{" "}
              {row.status === "PAUSED"
                ? "Pausa confirmada"
                : row.status === "MANUAL" || row.status === "FAILED"
                  ? "Confira e pause no gerenciador"
                  : row.attention
                    ? "Aguardando pausa. Confira no gerenciador"
                    : "Aguardando confirmação da pausa"}
              {admin && row.attempts ? ` (${row.attempts} tentativas)` : ""}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

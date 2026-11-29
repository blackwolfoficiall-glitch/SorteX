"use client";

import {
  Check,
  Copy,
  ExternalLink,
  LoaderCircle,
  RefreshCw,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import Button from "@/components/ui/Button";
import {
  formatPixCountdown,
  observePixDeadline,
  pendingPixStatus,
  pixRemainingMillis,
} from "../../../../packages/contracts/src/pix-countdown";
import type { Payment } from "@/lib/payments/types";

export default function PixPaymentView({
  payment,
  refreshing = false,
  refreshError = "",
  onRefresh,
}: {
  payment: Payment;
  refreshing?: boolean;
  refreshError?: string;
  onRefresh?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [, tick] = useState(0);
  const [suspendedPayment, setSuspendedPayment] = useState<Payment | null>(null);
  const { pixExpiresAt, serverNow, purchase: { expiresAt: reservationExpiresAt } } = payment;
  const deadline = useMemo(
    () => observePixDeadline({ pixExpiresAt, serverNow }, performance.now(), reservationExpiresAt),
    [pixExpiresAt, serverNow, reservationExpiresAt],
  );
  const pending = pendingPixStatus(payment.status);
  const remaining = pixRemainingMillis(deadline, performance.now());
  const payable = pending && remaining !== null && remaining > 0 &&
    !refreshError && suspendedPayment !== payment && typeof document !== "undefined" && !document.hidden;

  useEffect(() => {
    if (!pending || !deadline) return;
    const timer = window.setInterval(() => {
      tick((value) => value + 1);
      if (pixRemainingMillis(deadline, performance.now()) === 0)
        window.clearInterval(timer);
    }, 250);
    return () => window.clearInterval(timer);
  }, [deadline, pending]);

  useEffect(() => {
    function visibilityChanged() {
      if (document.hidden) setSuspendedPayment(payment);
      else if (pending) onRefresh?.();
    }
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => document.removeEventListener("visibilitychange", visibilityChanged);
  }, [payment, pending, onRefresh]);

  function stillPayable() {
    return payable && !document.hidden &&
      (pixRemainingMillis(deadline, performance.now()) ?? 0) > 0;
  }

  async function copy() {
    if (!payment.pixCopyPaste || !stillPayable()) return;
    await navigator.clipboard.writeText(payment.pixCopyPaste);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }
  return (
    <div className="text-center">
      <p className="text-sm font-bold uppercase tracking-wider text-violet-700">
        PIX Mercado Pago · Sandbox
      </p>
      {payable && payment.pixQrCodeBase64 && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={`data:image/png;base64,${payment.pixQrCodeBase64}`}
          alt="QR Code PIX"
          className="mx-auto mt-5 h-60 w-60 rounded-2xl border bg-white p-3"
        />
      )}
      <p className="mt-5 text-sm text-zinc-500">Valor</p>
      <p className="text-3xl font-black">
        R$ {payment.amount.toFixed(2).replace(".", ",")}
      </p>
      {payable && remaining !== null && (
        <p className="mt-3 text-sm text-zinc-500">
          Tempo restante do Pix: <strong>{formatPixCountdown(remaining)}</strong>
        </p>
      )}
      {payable && payment.pixCopyPaste && (
        <div className="mt-5 rounded-2xl bg-zinc-50 p-4 text-left">
          <p className="break-all text-xs text-zinc-600">
            {payment.pixCopyPaste}
          </p>
          <Button className="mt-3 w-full" variant="outline" onClick={copy}>
            {copied ? <Check size={17} /> : <Copy size={17} />}
            {copied ? "Copiado" : "Copiar código PIX"}
          </Button>
        </div>
      )}
      {payable && payment.boletoUrl && (
        <a
          href={payment.boletoUrl}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => { if (!stillPayable()) event.preventDefault(); }}
          className="mt-4 inline-flex items-center gap-2 text-sm font-bold text-violet-700"
        >
          Abrir instruções do Mercado Pago <ExternalLink size={15} />
        </a>
      )}
      <div className="mt-5 rounded-xl bg-amber-50 p-3 text-sm text-amber-800">
        <p>{
          payment.status === "APPROVED"
            ? "Pagamento registrado pelo provedor. A confirmação dos títulos ainda não está disponível; consulte o organizador."
            : pending && !payable
              ? remaining === 0
                ? "O prazo deste Pix terminou. Aguarde a confirmação do provedor sobre o pedido."
                : "O código Pix fica oculto até o provedor confirmar um prazo válido."
              : pending
                ? "Aguardando pagamento. A SorteX consulta o status com o provedor."
                : "Este Pix não está disponível para pagamento. Consulte o status do pedido."
        }</p>
        {refreshError && <p className="mt-2 font-semibold">{refreshError}</p>}
        {onRefresh && (
          <Button
            className="mt-3 w-full"
            variant="outline"
            disabled={refreshing}
            onClick={onRefresh}
          >
            {refreshing ? (
              <LoaderCircle className="animate-spin" size={17} />
            ) : (
              <RefreshCw size={17} />
            )}
            Consultar novamente
          </Button>
        )}
      </div>
    </div>
  );
}

import assert from "node:assert/strict";
import { chromium, expect, webkit } from "@playwright/test";

const origin = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3149");
assert.equal(origin.hostname, "127.0.0.1");
assert.equal(origin.protocol, "http:");

const useChromium = process.env.PLAYWRIGHT_BROWSER === "chromium";
const browser = useChromium
  ? await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_BINARY })
  : await webkit.launch();
const now = "2026-11-29T16:00:00.000Z";
const reserveExpiry = "2026-11-29T16:31:00.000Z";
const campaign = { id: "fixture-campaign", slug: "fixture", title: "Campanha sintética" };
const order = {
  id: "fixture-order", campaign, expiresAt: reserveExpiry,
  status: "AWAITING_PAYMENT", quantity: 1, subtotal: 1, discount: 0, total: 1,
};
const payment = {
  purchaseId: order.id, id: "fixture-payment", method: "PIX",
  purchase: { ...order, tickets: [{ number: 1, status: "RESERVED" }] },
  status: "PENDING", amount: 1,
  // Not a valid code or payable destination.
  pixCopyPaste: "pix-sintetico",
  pixQrCodeBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/nWQAAAAASUVORK5CYII=",
  boletoUrl: "https://example.invalid/sintetico",
  expiresAt: reserveExpiry, serverNow: now, pixExpiresAt: "2026-11-29T16:30:00.000Z",
};

async function fixture({ suppliedPayment, paymentAttempted, status = 200 }, check) {
  const context = await browser.newContext();
  const requests = [];
  try {
    await context.addCookies([{ name: "sortex_access_token", value: "synthetic-checkout-fixture", url: origin.origin }]);
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin.origin) return route.abort();
      if (!url.pathname.startsWith("/api/")) return route.continue();
      requests.push([request.method(), url.pathname]);
      if (url.pathname === "/api/auth/me" && request.method() === "GET")
        return route.fulfill({ json: { id: "fixture-buyer", name: "Comprador Sintético", email: "buyer@example.invalid", role: "BUYER" } });
      if (url.pathname === `/api/purchases/${order.id}` && request.method() === "GET")
        return route.fulfill({ json: { ...order, paymentAttempted } });
      if (url.pathname === `/api/payments/purchase/${order.id}` && request.method() === "GET")
        return route.fulfill(suppliedPayment ? { json: suppliedPayment } : { status, json: {} });
      if (url.pathname === `/api/payments/${payment.id}` && request.method() === "GET")
        return route.fulfill({ json: suppliedPayment });
      return route.fulfill({ status: 503, json: {} });
    });
    const page = await context.newPage();
    await check(page);
    assert.ok(requests.every(([, pathname]) => !pathname.endsWith("/cancel")));
  } finally {
    await context.close();
  }
}

try {
  const checkout = new URL(`/comprador/checkout/${order.id}`, origin).href;
  await fixture({ paymentAttempted: false, status: 404 }, async (page) => {
    await page.goto(checkout);
    await expect(page.getByRole("button", { name: "Cancelar e voltar" })).toBeEnabled();
  });
  await fixture({ paymentAttempted: false, status: 503 }, async (page) => {
    await page.goto(checkout);
    await expect(page.getByRole("button", { name: "Consultar pagamento" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancelar e voltar" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Voltar à campanha" })).toBeVisible();
  });
  await fixture({ suppliedPayment: payment, paymentAttempted: true }, async (page) => {
    await page.clock.install({ time: new Date("2030-01-01T08:01:00Z") });
    await page.goto(checkout);
    await expect(page.getByRole("img", { name: "QR Code PIX" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Copiar código PIX" })).toBeEnabled();
    await expect(page.getByText("30:00")).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancelar e voltar" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Voltar à campanha" })).toBeVisible();
    await page.clock.fastForward(30 * 60 * 1000);
    await expect(page.getByRole("img", { name: "QR Code PIX" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Copiar código PIX" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /Abrir instruções/ })).toHaveCount(0);
    await expect(page.getByText(/Aguarde a confirmação do provedor sobre o pedido/)).toBeVisible();
  });
  await fixture({ suppliedPayment: { ...payment, pixExpiresAt: null }, paymentAttempted: true }, async (page) => {
    await page.goto(checkout);
    await expect(page.getByText(/código Pix fica oculto/)).toBeVisible();
    await expect(page.getByRole("img", { name: "QR Code PIX" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Copiar código PIX" })).toHaveCount(0);
  });
  await fixture({ suppliedPayment: { ...payment, status: "APPROVED" }, paymentAttempted: true }, async (page) => {
    await page.goto(checkout);
    await expect(page.getByText(/confirmação dos títulos ainda não está disponível/)).toBeVisible();
    assert.equal(page.url(), checkout);
    await page.goto(new URL(`/comprador/pagamento/sucesso/${payment.id}`, origin).href);
    await expect(page.getByRole("heading", { name: "Confirmação em andamento" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Pagamento confirmado!" })).toHaveCount(0);
  });
  console.log("5 cenários sintéticos do checkout aprovados; todas as chamadas externas bloqueadas.");
} finally {
  await browser.close();
}

import type { Payment } from "./types";

export function hasConfirmedTitles(payment: Payment) {
  return payment.status === "APPROVED" &&
    payment.purchase.status === "PAID" &&
    payment.purchase.quantity > 0 &&
    Array.isArray(payment.purchase.tickets) &&
    payment.purchase.tickets.length === payment.purchase.quantity &&
    payment.purchase.tickets.every(({ status }) => status === "SOLD");
}

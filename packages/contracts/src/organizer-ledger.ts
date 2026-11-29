// These states belong to a legacy internal ledger, not to a payable balance.
export const organizerLedgerStatuses = {
  PENDING: 'Registrado no histórico',
  AVAILABLE: 'Registrado no histórico',
  BLOCKED: 'Registrado no histórico',
  COMPLETED: 'Registrado como concluído',
  CANCELLED: 'Cancelado',
  REVERSED: 'Revertido',
} as const;

export function organizerLedgerStatusLabel(status: string) {
  return Object.hasOwn(organizerLedgerStatuses, status)
    ? organizerLedgerStatuses[status as keyof typeof organizerLedgerStatuses]
    : 'Registrado no histórico';
}

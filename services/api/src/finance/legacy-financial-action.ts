import { GoneException } from '@nestjs/common';

export function legacyFinancialActionUnavailable(): never {
  throw new GoneException(
    'Esta ação não é feita pela SorteX. Pagamentos e reembolsos são tratados diretamente com o organizador e o gateway de pagamento.',
  );
}

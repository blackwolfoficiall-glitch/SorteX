import { ServiceUnavailableException } from '@nestjs/common';
import { Prisma, type PrismaClient } from '@prisma/client';
import {
  isSerializationConflict,
  serializationBackoff,
} from '../common/serialization-conflict';

export async function serializableReservationTransition<T>(
  prisma: Pick<PrismaClient, '$transaction'>,
  transition: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  for (let retry = 0; retry < 5; retry += 1) {
    try {
      return await prisma.$transaction(transition, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      if (!isSerializationConflict(error)) throw error;
      if (retry < 4) await serializationBackoff(retry);
    }
  }
  throw new ServiceUnavailableException(
    'A reserva mudou durante a operação. Tente novamente.',
  );
}

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class BalanceAvailabilityService {
  // Kept injectable so any old in-process caller is safe during rollback or
  // mixed-version migration. Sale history is never unlocked by the clock.
  constructor(_prisma: PrismaService) {}

  async releaseDue(_accountId?: string) {
    return { released: 0 };
  }
}

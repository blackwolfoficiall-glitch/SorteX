import type { PrismaService } from '../prisma/prisma.service';
import { BalanceAvailabilityService } from './balance-availability.service';

describe('BalanceAvailabilityService historical release is disabled', () => {
  const account = { pendingBalance: 50, availableBalance: 8 };
  const entry = {
    amount: 50,
    status: 'PENDING',
    availableAt: new Date('2020-01-01T00:00:00Z'),
  };
  const notAccessed = () =>
    new Proxy(
      {},
      {
        get: jest.fn(() => {
          throw new Error('The retired routine must not access persistence.');
        }),
      },
    ) as PrismaService;

  it('keeps a matured historical entry and both balances unchanged', async () => {
    const before = structuredClone({ account, entry });
    await expect(
      new BalanceAvailabilityService(notAccessed()).releaseDue('account-1'),
    ).resolves.toEqual({ released: 0 });
    expect({ account, entry }).toEqual(before);
  });

  it('remains inert under repeat and concurrent job invocation', async () => {
    const service = new BalanceAvailabilityService(notAccessed());
    expect(
      await Promise.all([
        service.releaseDue(),
        service.releaseDue('account-1'),
      ]),
    ).toEqual([{ released: 0 }, { released: 0 }]);
  });

  it('never attempts a write or BALANCE_RELEASED audit, even without account scope', async () => {
    const transaction = jest.fn();
    const prisma = { $transaction: transaction } as unknown as PrismaService;
    await expect(
      new BalanceAvailabilityService(prisma).releaseDue(),
    ).resolves.toEqual({ released: 0 });
    expect(transaction).not.toHaveBeenCalled();
  });
});

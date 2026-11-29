import { GoneException } from '@nestjs/common';
import { AffiliateAdminController } from '../affiliates/affiliate-admin.controller';
import { AffiliatesController } from '../affiliates/affiliates.controller';
import { AdminFinanceController, FinanceController } from './finance.controller';
import { FinanceService } from './finance.service';

describe('legacy financial routes without custody', () => {
  const forbiddenWrite = new Proxy({}, {
    get: (_target, key) => {
      throw new Error(`unexpected method call: ${String(key)}`);
    },
  }) as never;
  const organizer = new FinanceController(forbiddenWrite);
  const admin = new AdminFinanceController(forbiddenWrite);
  const affiliate = new AffiliatesController(forbiddenWrite);
  const affiliateAdmin = new AffiliateAdminController(forbiddenWrite);

  it.each([
    ['payout request', () => organizer.request()],
    ['payout cancellation', () => organizer.cancel()],
    ['account block', () => admin.blockAccount()],
    ['account unblock', () => admin.unblockAccount()],
    ['payout approval', () => admin.approve()],
    ['payout rejection', () => admin.reject()],
    ['payout processing', () => admin.processing()],
    ['payout completion', () => admin.completed()],
    ['manual adjustment', () => admin.adjustment()],
    ['affiliate payout', () => affiliate.payout()],
    ['affiliate release', () => affiliate.releaseCommission()],
    ['affiliate pay', () => affiliate.payCommission()],
    ['affiliate review', () => affiliateAdmin.review()],
  ])('%s returns Gone without accessing any write service', (_name, invoke) => {
    expect(invoke).toThrow(GoneException);
    expect(invoke).toThrow(/Esta ação não é feita pela SorteX/);
  });

  it('reads organizer financial overview without creating accounts or moving values', async () => {
    const findUnique = jest.fn().mockResolvedValue(null);
    const aggregate = jest.fn().mockResolvedValue({ _sum: {} });
    const availability = { releaseDue: jest.fn() };
    const finance = new FinanceService({
      financialAccount: { findUnique },
      payment: { aggregate },
      payoutRequest: { aggregate },
    } as never, availability as never);
    await expect(finance.overview({ id: 'organizer-test' } as never))
      .resolves.toMatchObject({ account: null, balance: { gross: 0, available: 0 } });
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(availability.releaseDue).not.toHaveBeenCalled();
  });
});

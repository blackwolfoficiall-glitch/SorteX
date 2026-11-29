import {
  assertCampaignOperable,
  blockedPaymentReview,
  lockCampaignOperation,
  metadataObject,
} from '../common/campaign-operational-lock';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  GatewayProvider,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  PurchaseStatus,
  TicketStatus,
  UserRole,
} from '@prisma/client';
import {
  isSerializationConflict,
  serializationBackoff,
} from '../common/serialization-conflict';
import {
  absoluteProviderDate,
  decideApproval,
  MIN_PAYMENT_RESERVATION_SECONDS,
} from './pix-expiry-policy';
import { queuePaymentReview } from '../payment-reviews/payment-review-queue';
import { createHash, randomUUID } from 'node:crypto';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { PrismaService } from '../prisma/prisma.service';
import type { CreateCardPaymentDto } from './dto/create-card-payment.dto';
import type { CreatePixPaymentDto } from './dto/create-pix-payment.dto';
import type {
  GatewayPaymentResult,
  GatewayWebhookContext,
} from './gateways/payment-gateway.provider';
import { PaymentGatewayService } from './gateways/payment-gateway.service';
import { PaymentFeeService } from './payment-fee.service';
import { InstantPrizeDetectionService } from '../draws/instant-prize-detection.service';
import { FinancialLedgerService } from '../finance/financial-ledger.service';
import { AffiliateCommissionService } from '../affiliates/affiliate-commission.service';
import { CrmSyncService } from '../crm/crm-sync.service';
import { CampaignMilestonesService } from '../campaigns/campaign-milestones.service';
import {
  releaseUnusedCouponCapacity,
  type ClosedProviderAttempt,
} from '../purchases/coupon-release';

import {
  nativeSandboxPixEnabled,
  sandboxPixTicketUrl,
} from './native-sandbox-pix';

const paymentInclude = {
  purchase: {
    include: {
      tickets: { orderBy: { number: 'asc' as const } },
      buyer: { select: { email: true } },
      campaign: {
        select: {
          id: true,
          slug: true,
          title: true,
          coverImage: true,
          organizerId: true,
          publicationBlocked: true,
        },
      },
    },
  },
} as const satisfies Prisma.PaymentInclude;

type PaymentPayload = Prisma.PaymentGetPayload<{
  include: typeof paymentInclude;
}>;

@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateways: PaymentGatewayService,
    private readonly fees: PaymentFeeService,
    private readonly instantPrizes: InstantPrizeDetectionService,
    private readonly ledger: FinancialLedgerService,
    private readonly affiliateCommissions: AffiliateCommissionService,
    private readonly crmSync: CrmSyncService,
    private readonly campaignMilestones: CampaignMilestonesService,
  ) {}

  async createPix(user: AuthenticatedUser, data: CreatePixPaymentDto) {
    return this.sanitize(
      await this.create(user, data.purchaseId, PaymentMethod.PIX),
    );
  }

  nativeSandboxPixConfig() {
    return {
      provider: GatewayProvider.MERCADO_PAGO,
      method: PaymentMethod.PIX,
      environment: 'sandbox' as const,
      enabled: nativeSandboxPixEnabled(),
    };
  }

  async createNativeSandboxPix(
    user: AuthenticatedUser,
    data: CreatePixPaymentDto,
  ) {
    this.ensureBuyer(user);
    this.requireNativeSandboxPix();
    if (data.acceptedTerms !== true)
      throw new BadRequestException('Confirme que se trata de um teste.');
    return this.nativeSandboxPixRecord(
      await this.create(
        user,
        data.purchaseId,
        PaymentMethod.PIX,
        undefined,
        true,
      ),
    );
  }

  async nativeSandboxPixStatus(purchaseId: string, user: AuthenticatedUser) {
    this.ensureBuyer(user);
    this.requireNativeSandboxPix();
    const payment = await this.prisma.payment.findFirst({
      where: {
        purchaseId,
        buyerId: user.id,
        provider: GatewayProvider.MERCADO_PAGO,
        method: PaymentMethod.PIX,
        metadata: { path: ['nativeSandboxPix'], equals: true },
      },
      select: {
        id: true,
        purchaseId: true,
        status: true,
        amount: true,
        expiresAt: true,
        providerPaymentId: true,
        metadata: true,
        campaign: { select: { publicationBlocked: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (payment) this.assertPaymentOperable(payment.campaign, payment.metadata);
    return payment ? this.nativeSandboxPixRecord(payment) : null;
  }

  private requireNativeSandboxPix() {
    if (!nativeSandboxPixEnabled()) {
      throw new ServiceUnavailableException(
        'Pix de teste indisponível neste ambiente.',
      );
    }
  }

  private nativeSandboxPixRecord(
    payment: Pick<
      PaymentPayload,
      | 'id'
      | 'purchaseId'
      | 'status'
      | 'amount'
      | 'expiresAt'
      | 'providerPaymentId'
      | 'metadata'
    >,
  ) {
    const now = new Date();
    const pixExpiresAt = this.pixExpiry(payment.metadata, payment.expiresAt);
    return {
      id: payment.id,
      purchaseId: payment.purchaseId,
      status: payment.status,
      amount: Number(payment.amount),
      expiresAt: payment.expiresAt,
      pixExpiresAt,
      serverNow: now,
      environment: 'sandbox' as const,
      awaitingProvider: !payment.providerPaymentId,
    };
  }

  async createCard(user: AuthenticatedUser, data: CreateCardPaymentDto) {
    return this.sanitize(
      await this.create(user, data.purchaseId, PaymentMethod.CREDIT_CARD, {
        cardToken: data.cardToken,
        paymentMethodId: data.paymentMethodId,
        installments: data.installments,
      }),
    );
  }

  async get(id: string, user: AuthenticatedUser) {
    this.ensureBuyer(user);
    return this.sanitize(await this.findOwned(id, user.id));
  }

  async getByPurchase(purchaseId: string, user: AuthenticatedUser) {
    this.ensureBuyer(user);
    const payment = await this.prisma.payment.findFirst({
      where: { purchaseId, buyerId: user.id },
      include: paymentInclude,
      orderBy: { createdAt: 'desc' },
    });
    if (!payment) throw new NotFoundException('Pagamento não encontrado.');
    return this.sanitize(payment);
  }

  async refreshStatus(id: string, user: AuthenticatedUser) {
    this.ensureBuyer(user);
    const payment = await this.findOwned(id, user.id);
    const terminalStatuses: PaymentStatus[] = [
      PaymentStatus.APPROVED,
      PaymentStatus.REJECTED,
      PaymentStatus.CANCELLED,
      PaymentStatus.EXPIRED,
      PaymentStatus.REFUNDED,
      PaymentStatus.CHARGEBACK,
    ];
    if (terminalStatuses.includes(payment.status))
      return this.sanitize(payment);
    this.assertPaymentOperable(payment.purchase.campaign, payment.metadata);
    if (!payment.providerPaymentId) {
      throw new ConflictException(
        'O PIX ainda não foi gerado. Tente gerar o pagamento novamente.',
      );
    }

    if (this.jsonObject(payment.metadata).nativeSandboxPix === true)
      this.requireNativeSandboxPix();
    const gatewayPayment = await this.gateways
      .get(payment.provider)
      .getPaymentStatus(payment.providerPaymentId);
    if (gatewayPayment.providerPaymentId !== payment.providerPaymentId)
      throw new ConflictException(
        'Identificador da ordem do provedor divergente.',
      );
    const fingerprint = createHash('sha256')
      .update(
        `${payment.id}:${gatewayPayment.status}:${gatewayPayment.rawStatus || ''}:${gatewayPayment.approvedAt?.toISOString() ?? ''}:${gatewayPayment.expiresAt?.toISOString() ?? ''}`,
      )
      .digest('hex')
      .slice(0, 24);
    const providerEventId = `poll:${payment.id}:${fingerprint}`;
    const existingEvent = await this.prisma.paymentEvent.findUnique({
      where: {
        provider_providerEventId: {
          provider: payment.provider,
          providerEventId,
        },
      },
    });
    if (existingEvent?.processed) {
      return this.sanitize(await this.findOwned(id, user.id));
    }
    const event =
      existingEvent ||
      (await this.createOrReadPaymentEvent({
        paymentId: payment.id,
        provider: payment.provider,
        providerEventId,
        eventType: 'PAYMENT_STATUS_POLLED',
        payload: {
          source: 'POLLING',
          status: gatewayPayment.status,
        },
      }));
    if (event.processed)
      return this.sanitize(await this.findOwned(id, user.id));
    try {
      const { payment: updated, duplicate } = await this.processGatewayUpdate(
        event.id,
        gatewayPayment,
      );
      if (duplicate) return this.sanitize(await this.findOwned(id, user.id));
      if (updated.status === PaymentStatus.APPROVED) {
        await this.instantPrizes.detectForPurchase(updated.purchaseId);
      }
      await this.auditPayment(
        payment.id,
        user,
        'PAYMENT_STATUS_REFRESHED',
        payment.status,
        updated.status,
      );
      return this.sanitize(await this.findOwned(id, user.id));
    } catch (error) {
      await this.prisma.paymentEvent.updateMany({
        where: { id: event.id, processed: false },
        data: { errorMessage: this.safeError(error) },
      });
      throw error;
    }
  }

  async listMine(user: AuthenticatedUser, status?: PaymentStatus) {
    this.ensureBuyer(user);
    const payments = await this.prisma.payment.findMany({
      where: { buyerId: user.id, ...(status ? { status } : {}) },
      include: paymentInclude,
      orderBy: { createdAt: 'desc' },
    });
    return payments.map((payment) => this.sanitize(payment));
  }

  publicConfig() {
    return {
      provider: GatewayProvider.MERCADO_PAGO,
      environment: process.env.PAYMENT_ENV || 'sandbox',
      publicKey: process.env.MERCADO_PAGO_PUBLIC_KEY || null,
      maxInstallments: Math.min(
        12,
        Math.max(1, Number(process.env.MAX_CARD_INSTALLMENTS || 12)),
      ),
      estimatedFeePercent: Math.max(
        0,
        Number(process.env.MERCADO_PAGO_ESTIMATED_FEE_PERCENT || 0),
      ),
    };
  }

  async handleMercadoPagoWebhook(context: GatewayWebhookContext) {
    const provider = this.gateways.get(GatewayProvider.MERCADO_PAGO);
    provider.validateWebhook(context);
    const event = provider.parseWebhookEvent(context);
    let storedEvent = await this.prisma.paymentEvent.findUnique({
      where: {
        provider_providerEventId: {
          provider: GatewayProvider.MERCADO_PAGO,
          providerEventId: event.providerEventId,
        },
      },
    });
    if (storedEvent?.processed) return { received: true, duplicate: true };
    if (!storedEvent) {
      storedEvent = await this.createOrReadPaymentEvent({
        provider: GatewayProvider.MERCADO_PAGO,
        providerEventId: event.providerEventId,
        eventType: event.eventType,
        payload: event.payload as Prisma.InputJsonValue,
      });
      if (storedEvent.processed) return { received: true, duplicate: true };
    }

    let trackedPayment = await this.prisma.payment.findFirst({
      where: {
        provider: GatewayProvider.MERCADO_PAGO,
        providerPaymentId: event.resourceId,
      },
      select: { id: true, metadata: true },
    });
    if (!trackedPayment) {
      const details = event.payload?.data;
      const hint =
        details && typeof details === 'object' && !Array.isArray(details)
          ? (details as Record<string, unknown>)
          : null;
      const reference = hint?.external_reference;
      // The signed query binds the order id, not this body field. Use a
      // reference only to detect a local handoff, never to link or settle it.
      if (
        context.dataId === event.resourceId &&
        hint?.id === event.resourceId &&
        typeof reference === 'string' &&
        /^sortex-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
          reference,
        )
      ) {
        const attempt = await this.prisma.payment.findUnique({
          where: { externalReference: reference },
          select: {
            id: true,
            provider: true,
            providerPaymentId: true,
            status: true,
            activePurchaseKey: true,
            metadata: true,
          },
        });
        if (attempt?.provider === GatewayProvider.MERCADO_PAGO) {
          // Checkout may have committed between the two queries.
          if (attempt.providerPaymentId === event.resourceId) {
            trackedPayment = { id: attempt.id, metadata: attempt.metadata };
          } else if (
            !attempt.providerPaymentId &&
            attempt.activePurchaseKey &&
            attempt.status === PaymentStatus.CREATED
          ) {
            const pending = await this.prisma.paymentEvent.updateMany({
              where: { id: storedEvent.id, processed: false },
              data: { errorMessage: 'ORDER_LINK_PENDING' },
            });
            if (!pending.count) return { received: true, duplicate: true };
            throw new ServiceUnavailableException(
              'A order ainda está sendo vinculada ao pedido.',
            );
          }
        }
      }
    }
    if (!trackedPayment) {
      await this.prisma.$transaction(async (transaction) => {
        await transaction.paymentEvent.update({
          where: { id: storedEvent.id },
          data: {
            processed: true,
            processedAt: new Date(),
            errorMessage: 'RESOURCE_NOT_TRACKED',
          },
        });
        await transaction.auditLog.create({
          data: {
            entityType: 'PAYMENT_WEBHOOK',
            entityId: storedEvent.id,
            action: 'PAYMENT_WEBHOOK_IGNORED',
            previousData: Prisma.JsonNull,
            newData: { processed: true },
            metadata: {
              provider: GatewayProvider.MERCADO_PAGO,
              reason: 'RESOURCE_NOT_TRACKED',
              eventType: event.eventType,
            },
          },
        });
      });
      return { received: true, duplicate: false, ignored: true };
    }

    try {
      if (this.jsonObject(trackedPayment.metadata).nativeSandboxPix === true)
        this.requireNativeSandboxPix();
      const gatewayPayment = await provider.getPaymentStatus(event.resourceId);
      if (gatewayPayment.providerPaymentId !== event.resourceId)
        throw new ConflictException(
          'Identificador da ordem do provedor divergente.',
        );
      const { payment: result, duplicate } = await this.processGatewayUpdate(
        storedEvent.id,
        gatewayPayment,
      );
      if (duplicate) return { received: true, duplicate: true };
      if (result.status === PaymentStatus.APPROVED) {
        await this.instantPrizes.detectForPurchase(result.purchaseId);
      }
      return { received: true, duplicate: false, status: result.status };
    } catch (error) {
      // A failed attempt must not overwrite an acknowledgement committed by
      // another delivery of the same event.
      await this.prisma.paymentEvent.updateMany({
        where: { id: storedEvent.id, processed: false },
        data: { errorMessage: this.safeError(error) },
      });
      throw error;
    }
  }

  async organizerSummary(user: AuthenticatedUser) {
    if (user.role !== UserRole.ORGANIZER) {
      throw new ForbiddenException('Acesso exclusivo do organizador.');
    }
    const where = { organizerId: user.id };
    const [approved, pending, rejected, sums, latest] = await Promise.all([
      this.prisma.payment.count({
        where: { ...where, status: PaymentStatus.APPROVED },
      }),
      this.prisma.payment.count({
        where: {
          ...where,
          status: {
            in: [
              PaymentStatus.CREATED,
              PaymentStatus.PENDING,
              PaymentStatus.PROCESSING,
            ],
          },
        },
      }),
      this.prisma.payment.count({
        where: { ...where, status: PaymentStatus.REJECTED },
      }),
      this.prisma.payment.aggregate({
        where: { ...where, status: PaymentStatus.APPROVED },
        _sum: {
          amount: true,
          platformFee: true,
          gatewayFee: true,
          netAmount: true,
        },
      }),
      this.prisma.payment.findMany({
        where,
        select: {
          id: true,
          method: true,
          status: true,
          amount: true,
          platformFee: true,
          gatewayFee: true,
          netAmount: true,
          createdAt: true,
          purchase: {
            select: {
              quantity: true,
              buyer: { select: { name: true } },
              campaign: { select: { title: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
    ]);
    return {
      approved,
      pending,
      rejected,
      grossRevenue: Number(sums._sum.amount || 0),
      platformFee: Number(sums._sum.platformFee || 0),
      gatewayFee: Number(sums._sum.gatewayFee || 0),
      estimatedNetAmount: Number(sums._sum.netAmount || 0),
      latest: latest.map((payment) => ({
        ...payment,
        amount: Number(payment.amount),
        platformFee: Number(payment.platformFee),
        gatewayFee: Number(payment.gatewayFee),
        netAmount: Number(payment.netAmount),
      })),
    };
  }

  private async create(
    user: AuthenticatedUser,
    purchaseId: string,
    method: PaymentMethod,
    card?: {
      cardToken: string;
      paymentMethodId: string;
      installments: number;
    },
    nativeSandbox = false,
  ) {
    this.ensureBuyer(user);
    if (
      (process.env.PAYMENT_ENV || 'sandbox') !== 'sandbox' ||
      ![undefined, '', 'false', '0'].includes(process.env.FEATURE_REAL_PAYMENTS)
    ) {
      throw new ServiceUnavailableException('Vendas reais estão desativadas.');
    }
    const prepared = await this.preparePayment(
      user,
      purchaseId,
      method,
      card?.installments,
      nativeSandbox,
    );
    if (prepared.existing && prepared.payment.providerPaymentId) {
      return prepared.payment;
    }
    const current = await this.prisma.payment.findUniqueOrThrow({
      where: { id: prepared.payment.id },
      select: {
        metadata: true,
        campaign: { select: { publicationBlocked: true } },
      },
    });
    this.assertPaymentOperable(current.campaign, current.metadata);
    const provider = this.gateways.get(prepared.payment.provider);
    const names = user.name.trim().split(/\s+/);
    const input = {
      amount: prepared.payment.amount.toFixed(2),
      externalReference: prepared.payment.externalReference,
      description: `SorteX - ${prepared.payment.purchase.campaign.title}`,
      payer: {
        email: user.email,
        firstName: names[0],
        lastName: names.slice(1).join(' ') || undefined,
        identificationType: user.cpf ? 'CPF' : undefined,
        identificationNumber: user.cpf || undefined,
      },
      expiresAt:
        prepared.payment.expiresAt || prepared.payment.purchase.expiresAt,
      idempotencyKey: prepared.payment.id,
    };

    try {
      if (nativeSandbox) this.requireNativeSandboxPix();
      const gatewayResult =
        method === PaymentMethod.PIX
          ? await provider.createPixPayment(input)
          : await provider.createCardPayment({
              ...input,
              cardToken: card!.cardToken,
              paymentMethodId: card!.paymentMethodId,
              installments: card!.installments,
            });
      if (
        !gatewayResult.providerPaymentId ||
        gatewayResult.externalReference !==
          prepared.payment.externalReference ||
        gatewayResult.method !== method ||
        !new Prisma.Decimal(gatewayResult.amount).equals(
          prepared.payment.amount,
        ) ||
        (nativeSandbox && !sandboxPixTicketUrl(gatewayResult.boletoUrl))
      ) {
        throw new BadGatewayException(
          'O provedor não confirmou uma cobrança correspondente do ambiente de teste.',
        );
      }
      const gatewayObservedAt = new Date();
      const acknowledgedExpiry = this.acknowledgedPixExpiry(
        gatewayResult,
        prepared.payment.purchase.expiresAt,
        gatewayObservedAt,
      );
      const withholdPix =
        method === PaymentMethod.PIX &&
        (!acknowledgedExpiry || acknowledgedExpiry <= gatewayObservedAt);
      const storedStatus = (
        [
          PaymentStatus.APPROVED,
          PaymentStatus.CANCELLED,
          PaymentStatus.EXPIRED,
        ] as PaymentStatus[]
      ).includes(gatewayResult.status)
        ? PaymentStatus.PROCESSING
        : gatewayResult.status;
      const updated = await this.reconcileSerializable(async (tx) => {
        const campaign = await lockCampaignOperation(
          tx,
          prepared.payment.campaignId,
        );
        const latest = await tx.payment.findUniqueOrThrow({
          where: { id: prepared.payment.id },
          select: { metadata: true },
        });
        const blocked =
          campaign.publicationBlocked || blockedPaymentReview(latest.metadata);
        return tx.payment.update({
          where: { id: prepared.payment.id },
          data: {
            providerPaymentId: gatewayResult.providerPaymentId,
            status: storedStatus,
            pixQrCode:
              nativeSandbox || blocked || withholdPix
                ? null
                : gatewayResult.pixQrCode,
            pixQrCodeBase64:
              nativeSandbox || blocked || withholdPix
                ? null
                : gatewayResult.pixQrCodeBase64,
            pixCopyPaste:
              nativeSandbox || blocked || withholdPix
                ? null
                : gatewayResult.pixCopyPaste,
            boletoUrl:
              nativeSandbox || blocked || withholdPix
                ? null
                : gatewayResult.boletoUrl,
            cardBrand: gatewayResult.cardBrand,
            cardLastFour: gatewayResult.cardLastFour,
            installments: gatewayResult.installments ?? card?.installments,
            failureReason: gatewayResult.failureReason,
            metadata: {
              ...metadataObject(latest.metadata),
              ...(blocked && { campaignBlockManualReview: true }),
              providerStatus: gatewayResult.rawStatus || '',
              ...(acknowledgedExpiry && {
                providerPixExpiresAt: acknowledgedExpiry.toISOString(),
              }),
              ...(gatewayResult.status === PaymentStatus.APPROVED &&
                !metadataObject(latest.metadata).firstConfirmedApprovalAt && {
                  firstConfirmedApprovalAt: gatewayObservedAt.toISOString(),
                }),
            },
            ...(storedStatus === PaymentStatus.REJECTED
              ? {
                  rejectedAt: new Date(),
                  activePurchaseKey: null,
                }
              : {}),
          },
          include: paymentInclude,
        });
      });
      this.assertPaymentOperable(updated.purchase.campaign, updated.metadata);
      await this.auditPayment(
        updated.id,
        user,
        'PAYMENT_PIX_CREATED',
        prepared.payment.status,
        updated.status,
      );
      return updated;
    } catch (error) {
      await this.prisma.payment.update({
        where: { id: prepared.payment.id },
        data: {
          failureReason: this.safeError(error),
        },
      });
      await this.auditPayment(
        prepared.payment.id,
        user,
        'PAYMENT_PROVIDER_ERROR',
        prepared.payment.status,
        prepared.payment.status,
      );
      throw error;
    }
  }

  private async preparePayment(
    user: AuthenticatedUser,
    purchaseId: string,
    method: PaymentMethod,
    installments?: number,
    nativeSandbox = false,
  ) {
    return this.reconcileSerializable(async (transaction) => {
      const existing = await transaction.payment.findUnique({
        where: { activePurchaseKey: purchaseId },
        include: paymentInclude,
      });
      if (existing) {
        if (existing.buyerId !== user.id)
          throw new ForbiddenException('Compra pertence a outro usuário.');
        assertCampaignOperable(
          await lockCampaignOperation(transaction, existing.campaignId),
        );
        this.assertPaymentOperable(
          existing.purchase.campaign,
          existing.metadata,
        );
        if (existing.method !== method)
          throw new ConflictException(
            'Já existe um pagamento ativo com outro método.',
          );
        if (
          (this.jsonObject(existing.metadata).nativeSandboxPix === true) !==
          nativeSandbox
        )
          throw new ConflictException(
            'Já existe uma tentativa de pagamento criada por outro fluxo.',
          );
        if (
          !existing.providerPaymentId &&
          (existing.purchase.status !== PurchaseStatus.AWAITING_PAYMENT ||
            existing.purchase.expiresAt <= new Date())
        ) {
          throw new BadRequestException(
            'A reserva terminou; não retome este Pix.',
          );
        }
        return { payment: existing, existing: true };
      }

      const purchase = await transaction.purchase.findFirst({
        where: { id: purchaseId, buyerId: user.id },
        include: {
          buyer: true,
          tickets: true,
          campaign: {
            include: {
              organizer: { include: { organizerProfile: true } },
            },
          },
        },
      });
      if (!purchase) throw new NotFoundException('Compra não encontrada.');
      assertCampaignOperable(
        await lockCampaignOperation(transaction, purchase.campaignId),
      );
      if (purchase.status !== PurchaseStatus.AWAITING_PAYMENT) {
        throw new BadRequestException(
          'A compra não está aguardando pagamento.',
        );
      }
      if (purchase.expiresAt <= new Date()) {
        throw new BadRequestException('A reserva expirou. Faça uma nova.');
      }
      if (
        purchase.tickets.length !== purchase.quantity ||
        purchase.tickets.some(
          (ticket) => ticket.status !== TicketStatus.RESERVED,
        )
      ) {
        throw new ConflictException('Os títulos não estão mais reservados.');
      }
      const amount = this.recalculateAmount(purchase);
      const fee = await this.fees.calculate(transaction, {
        amount,
        campaignId: purchase.campaignId,
        campaignCreatedAt: purchase.campaign.createdAt,
        campaignFeeWaived: purchase.campaign.platformFeeWaived,
        campaignCustomRate: purchase.campaign.customPlatformFee,
        organizerId: purchase.campaign.organizerId,
        profile: purchase.campaign.organizer.organizerProfile,
      });
      const minimumWindowSeconds = Math.max(
        MIN_PAYMENT_RESERVATION_SECONDS,
        Number(process.env.PAYMENT_RESERVATION_TTL_SECONDS) ||
          MIN_PAYMENT_RESERVATION_SECONDS,
      );
      const expiresAt = new Date(
        Math.max(
          purchase.expiresAt.getTime(),
          Date.now() + minimumWindowSeconds * 1000,
        ),
      );
      await transaction.purchase.update({
        where: { id: purchase.id },
        data: { expiresAt },
      });
      await transaction.ticket.updateMany({
        where: {
          purchaseId: purchase.id,
          status: TicketStatus.RESERVED,
        },
        data: { reservedUntil: expiresAt },
      });
      const id = randomUUID();
      const payment = await transaction.payment.create({
        data: {
          id,
          purchaseId: purchase.id,
          buyerId: purchase.buyerId,
          campaignId: purchase.campaignId,
          organizerId: purchase.campaign.organizerId,
          provider: GatewayProvider.MERCADO_PAGO,
          externalReference: `sortex-${id}`,
          activePurchaseKey: purchase.id,
          method,
          status: PaymentStatus.CREATED,
          amount,
          platformFee: fee.platformFee,
          platformFeeRate: fee.platformFeeRate,
          gatewayFee: fee.gatewayFee,
          gatewayFeeRate: fee.gatewayFeeRate,
          netAmount: fee.netAmount,
          installments,
          expiresAt,
          metadata: {
            firstCampaignFreeApplied: fee.firstCampaignFreeApplied,
            campaignFeeWaived: fee.campaignFeeWaived,
            founder: fee.founder,
            vip: fee.vip,
            platformFeeRule: fee.reason,
            platformFeeSource: fee.source,
            paymentEnvironment: process.env.PAYMENT_ENV || 'sandbox',
            ...(method === PaymentMethod.PIX && {
              requiresProviderPixExpiry: true,
            }),
            ...(nativeSandbox ? { nativeSandboxPix: true } : {}),
          },
        },
        include: paymentInclude,
      });
      return { payment, existing: false };
    });
  }

  private recalculateAmount(purchase: {
    quantity: number;
    unitPrice: Prisma.Decimal;
    subtotal: Prisma.Decimal;
    discount: Prisma.Decimal;
    total: Prisma.Decimal;
    promotionId: string | null;
  }) {
    // Charge the server-calculated snapshot. A later edit to the promotion
    // must not change the price agreed when the stock was held.
    const subtotal = purchase.unitPrice
      .mul(purchase.quantity)
      .toDecimalPlaces(2);
    if (
      !subtotal.equals(purchase.subtotal) ||
      purchase.discount.lt(0) ||
      (!purchase.promotionId && !purchase.discount.isZero()) ||
      !purchase.total.gt(0) ||
      !subtotal.sub(purchase.discount).equals(purchase.total)
    )
      throw new ConflictException(
        'Valores da reserva divergem. Faça uma nova reserva.',
      );
    return purchase.total;
  }

  private async createOrReadPaymentEvent(
    data: Prisma.PaymentEventUncheckedCreateInput,
  ) {
    try {
      return await this.prisma.paymentEvent.create({ data });
    } catch (error) {
      // Two first deliveries can both observe an absent event. Only the unique
      // provider/event pair can be reused, not an unrelated unique violation.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const existing = await this.prisma.paymentEvent.findUnique({
          where: {
            provider_providerEventId: {
              provider: data.provider,
              providerEventId: data.providerEventId,
            },
          },
        });
        if (existing) return existing;
      }
      throw error;
    }
  }

  private async reconcileSerializable<T>(
    reconcile: (transaction: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await this.prisma.$transaction(reconcile, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
      } catch (error) {
        // PostgreSQL aborted the whole transaction; no intermediate writes
        // survived. Re-read state in a new transaction, never repeat the SDK.
        if (!isSerializationConflict(error)) throw error;
        if (attempt < 4) await serializationBackoff(attempt);
      }
    }
    throw new ServiceUnavailableException(
      'Conciliação concorrente. Tente novamente.',
    );
  }

  private async processGatewayUpdate(
    eventId: string,
    gateway: GatewayPaymentResult,
    gatewayObservedAt = new Date(),
  ) {
    const result = await this.reconcileSerializable(
      // Event acknowledgement and accounting must commit together.
      async (transaction) => {
        const handled = await transaction.paymentEvent.findUnique({
          where: { id: eventId },
          select: { processed: true, paymentId: true },
        });
        if (handled?.processed && handled.paymentId) {
          return {
            payment: await transaction.payment.findUniqueOrThrow({
              where: { id: handled.paymentId },
            }),
            duplicate: true,
          };
        }
        const payment = await transaction.payment.findFirst({
          where: {
            provider: GatewayProvider.MERCADO_PAGO,
            OR: [
              { providerPaymentId: gateway.providerPaymentId },
              { externalReference: gateway.externalReference },
            ],
          },
          include: {
            purchase: { include: { tickets: true } },
            campaign: true,
          },
        });
        if (!payment)
          throw new NotFoundException('Referência externa inválida.');
        if (gateway.providerPaymentId !== payment.providerPaymentId) {
          throw new ConflictException(
            'Identificador da ordem do provedor divergente.',
          );
        }
        if (gateway.externalReference !== payment.externalReference) {
          throw new ConflictException('Referência externa divergente.');
        }
        if (!new Prisma.Decimal(gateway.amount).equals(payment.amount)) {
          throw new ConflictException('Valor do webhook divergente.');
        }
        const lockedCampaign = await lockCampaignOperation(
          transaction,
          payment.campaignId,
        );
        const held =
          lockedCampaign.publicationBlocked ||
          blockedPaymentReview(payment.metadata);
        if (
          held &&
          gateway.status === PaymentStatus.APPROVED &&
          !(
            payment.status === PaymentStatus.APPROVED &&
            payment.purchase.status === PurchaseStatus.PAID
          )
        ) {
          // Also quarantine campaigns blocked before this moderation workflow
          // existed; unblocking must never turn a held event into settlement.
          if (!blockedPaymentReview(payment.metadata)) {
            await transaction.payment.update({
              where: { id: payment.id },
              data: {
                metadata: {
                  ...metadataObject(payment.metadata),
                  campaignBlockManualReview: true,
                },
              },
            });
          }
          const id = `blocked-campaign-late-approval:${eventId}`;
          await transaction.auditLog.upsert({
            where: { id },
            create: {
              id,
              entityType: 'PAYMENT',
              entityId: payment.id,
              action: 'CAMPAIGN_BLOCK_PROVIDER_APPROVAL_REVIEW',
              metadata: {
                campaignId: payment.campaignId,
                eventId,
                localSettlement: false,
              },
            },
            update: {},
          });
          await transaction.paymentEvent.update({
            where: { id: eventId },
            data: {
              paymentId: payment.id,
              processed: true,
              processedAt: new Date(),
              errorMessage: 'CAMPAIGN_BLOCK_MANUAL_REVIEW',
            },
          });
          return { payment, duplicate: false };
        }
        if (gateway.reconciliationIssue) {
          throw new ConflictException(
            gateway.reconciliationIssue === 'PARTIAL_REFUND'
              ? 'Estorno parcial confirmado; requer conciliação manual.'
              : 'Contestação devolvida ao vendedor; requer conciliação manual.',
          );
        }
        const localApproval =
          payment.status === PaymentStatus.APPROVED &&
          payment.purchase.status === PurchaseStatus.PAID;
        const reversed =
          payment.status === PaymentStatus.REFUNDED ||
          payment.status === PaymentStatus.CHARGEBACK;
        const reversal =
          gateway.status === PaymentStatus.REFUNDED ||
          gateway.status === PaymentStatus.CHARGEBACK
            ? gateway.status
            : null;
        if (reversal && !localApproval && !reversed) {
          throw new ConflictException(
            'Reversão informada sem aprovação local; requer conciliação manual.',
          );
        }
        // A confirmação nunca pode ser reaberta por uma notificação tardia.
        // O ledger permite apenas um débito de reversão por pagamento liquidado.
        const closedPayment =
          (payment.status === PaymentStatus.CANCELLED ||
            payment.status === PaymentStatus.EXPIRED) &&
          (payment.purchase.status === PurchaseStatus.CANCELLED ||
            payment.purchase.status === PurchaseStatus.EXPIRED);
        if (
          reversed ||
          (localApproval && !reversal) ||
          (closedPayment && gateway.status !== PaymentStatus.APPROVED)
        ) {
          await transaction.auditLog.create({
            data: {
              entityType: 'PAYMENT',
              entityId: payment.id,
              action: 'PAYMENT_UPDATE_IDEMPOTENT',
              previousData: { status: payment.status },
              newData: { status: payment.status },
              metadata: { source: 'GATEWAY_EVENT', eventId },
            },
          });
          await transaction.paymentEvent.update({
            where: { id: eventId },
            data: {
              processed: true,
              processedAt: new Date(),
              paymentId: payment.id,
              errorMessage: null,
            },
          });
          return { payment, duplicate: false };
        }

        if (gateway.status === PaymentStatus.APPROVED) {
          const closedPurchases: PurchaseStatus[] = [
            PurchaseStatus.CANCELLED,
            PurchaseStatus.EXPIRED,
          ];
          const metadata = metadataObject(payment.metadata);
          const observed =
            absoluteProviderDate(metadata.firstConfirmedApprovalAt) ??
            gatewayObservedAt;
          const storedExpiry = this.pixExpiry(
            payment.metadata,
            payment.purchase.expiresAt,
          );
          const readExpiry = this.acknowledgedPixExpiry(
            gateway,
            payment.purchase.expiresAt,
            gatewayObservedAt,
          );
          const pixExpiresAt = storedExpiry ?? readExpiry;
          const conflictingExpiry = Boolean(
            storedExpiry &&
            gateway.expiresAt &&
            storedExpiry.getTime() !== gateway.expiresAt.getTime(),
          );
          const requiresExpiry =
            conflictingExpiry ||
            (metadata.requiresProviderPixExpiry === true && !pixExpiresAt);
          const deadline = pixExpiresAt ?? payment.purchase.expiresAt;
          const timing = decideApproval({
            deadline,
            verifiedAt: gatewayObservedAt,
            firstConfirmedAt: observed,
            approvedAt: gateway.approvedAt,
            invalidTimestamp: gateway.approvalTimestampInvalid,
            earliestPossibleAt: gateway.issuedAt,
          });
          const late =
            closedPurchases.includes(payment.purchase.status) ||
            metadata.approvedWithoutTicket === true ||
            timing === 'LATE';
          const pending = requiresExpiry || timing !== 'ON_TIME';
          if (late || pending) {
            const reason = late
              ? 'APPROVED_WITHOUT_TICKET'
              : timing === 'DEADLINE_AMBIGUOUS'
                ? 'APPROVAL_WINDOW_UNCERTAIN'
                : 'EVIDENCE_PENDING';
            const updated = await transaction.payment.update({
              where: { id: payment.id },
              data: {
                metadata: {
                  ...metadata,
                  ...(pixExpiresAt && {
                    providerPixExpiresAt: pixExpiresAt.toISOString(),
                  }),
                  firstConfirmedApprovalAt: observed.toISOString(),
                  approvalEvidenceReview: reason,
                  ...(late && { approvedWithoutTicket: true }),
                },
              },
            });
            if (reason !== 'EVIDENCE_PENDING')
              await queuePaymentReview(
                transaction,
                payment.id,
                reason,
                gatewayObservedAt,
              );
            await transaction.paymentEvent.update({
              where: { id: eventId },
              data: {
                paymentId: payment.id,
                processed: true,
                processedAt: gatewayObservedAt,
                errorMessage: reason,
              },
            });
            return {
              payment: updated,
              duplicate: false,
              late: late && metadata.approvedWithoutTicket !== true,
            };
          }
          const sold = await transaction.ticket.updateMany({
            where: {
              purchaseId: payment.purchaseId,
              status: TicketStatus.RESERVED,
            },
            data: { status: TicketStatus.SOLD, reservedUntil: null },
          });
          if (sold.count !== payment.purchase.quantity) {
            throw new ConflictException(
              'Quantidade de títulos reservados divergente.',
            );
          }
          const now = gateway.approvedAt ?? observed;
          await transaction.payment.update({
            where: { id: payment.id },
            data: {
              status: PaymentStatus.APPROVED,
              approvedAt: now,
              failureReason: null,
              metadata: {
                ...metadata,
                ...(pixExpiresAt && {
                  providerPixExpiresAt: pixExpiresAt.toISOString(),
                }),
                firstConfirmedApprovalAt: observed.toISOString(),
                approvalEvidenceReview: null,
                approvalTimeSource: gateway.approvedAt
                  ? 'PROVIDER'
                  : 'FIRST_CONFIRMED_OBSERVATION',
              },
            },
          });
          await transaction.purchase.update({
            where: { id: payment.purchaseId },
            data: { status: PurchaseStatus.PAID, confirmedAt: now },
          });
          await transaction.campaign.update({
            where: { id: payment.campaignId },
            data: {
              reservedNumbers: Math.max(
                0,
                payment.campaign.reservedNumbers - sold.count,
              ),
              soldNumbers: { increment: sold.count },
              grossRevenue: { increment: payment.amount },
            },
          });
          await transaction.promotionUsage.updateMany({
            where: { purchaseId: payment.purchaseId, status: 'RESERVED' },
            data: { status: 'APPROVED' },
          });
          await this.ledger.recordApprovedPayment(transaction, payment.id);
          await this.affiliateCommissions.recordApprovedPayment(
            transaction,
            payment.id,
          );
          await this.crmSync.syncApprovedPayment(transaction, payment.id);
        } else if (reversal) {
          await transaction.payment.update({
            where: { id: payment.id },
            data: {
              status: reversal,
              refundedAt:
                reversal === PaymentStatus.REFUNDED ? new Date() : undefined,
              activePurchaseKey: null,
              failureReason: null,
            },
          });
          await this.ledger.recordReversal(transaction, payment.id, reversal);
          await this.affiliateCommissions.reversePayment(
            transaction,
            payment.id,
            reversal,
          );
        } else {
          await this.applyNonApprovedStatus(transaction, payment, gateway);
        }
        if (payment.status !== gateway.status) {
          await transaction.auditLog.create({
            data: {
              entityType: 'PAYMENT',
              entityId: payment.id,
              action: 'PAYMENT_STATUS_UPDATED',
              previousData: { status: payment.status },
              newData: { status: gateway.status },
              metadata: { source: 'GATEWAY_EVENT', eventId },
            },
          });
        }
        await transaction.paymentEvent.update({
          where: { id: eventId },
          data: {
            paymentId: payment.id,
            processed: true,
            processedAt: new Date(),
            errorMessage: null,
          },
        });
        return {
          payment: await transaction.payment.findUniqueOrThrow({
            where: { id: payment.id },
          }),
          duplicate: false,
        };
      },
    );
    if ('late' in result && result.late) {
      throw new ConflictException(
        'Pagamento confirmado após encerramento da reserva; requer análise manual.',
      );
    }
    if (!result.duplicate && result.payment.status === PaymentStatus.APPROVED) {
      await this.campaignMilestones.evaluateReached(result.payment.campaignId);
    }
    return result;
  }

  async reconcileExpirationPayment(paymentId: string): Promise<{
    outcome: 'RESOLVED' | 'RETRY' | 'MANUAL';
    reason?: string;
  }> {
    let payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: { purchase: true },
    });
    if (metadataObject(payment?.metadata).approvedWithoutTicket === true)
      return { outcome: 'MANUAL', reason: 'APPROVED_WITHOUT_TICKET' };
    if (
      !payment ||
      payment.purchase.status === PurchaseStatus.PAID ||
      payment.purchase.status === PurchaseStatus.CANCELLED ||
      payment.purchase.status === PurchaseStatus.EXPIRED
    )
      return { outcome: 'RESOLVED' };
    const provider = this.gateways.get(payment.provider);
    if (!payment.providerPaymentId) {
      const linked = await provider.findPaymentByReference?.(
        payment.externalReference,
        payment.createdAt,
      );
      if (
        !linked ||
        !linked.providerPaymentId ||
        linked.externalReference !== payment.externalReference ||
        linked.method !== payment.method ||
        !new Prisma.Decimal(linked.amount).equals(payment.amount)
      )
        return { outcome: 'RETRY', reason: 'PAYMENT_NOT_LINKED' };
      await this.prisma.payment.updateMany({
        where: {
          id: payment.id,
          providerPaymentId: null,
          status: PaymentStatus.CREATED,
        },
        data: { providerPaymentId: linked.providerPaymentId },
      });
      payment = await this.prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
        include: { purchase: true },
      });
      if (
        !payment.providerPaymentId ||
        payment.providerPaymentId !== linked.providerPaymentId
      )
        return { outcome: 'RETRY', reason: 'PAYMENT_NOT_LINKED' };
    }
    const status = await provider.getPaymentStatus(payment.providerPaymentId);
    const observedAt = new Date();
    if (
      status.providerPaymentId !== payment.providerPaymentId ||
      status.externalReference !== payment.externalReference ||
      !new Prisma.Decimal(status.amount).equals(payment.amount)
    )
      return { outcome: 'MANUAL', reason: 'GATEWAY_DATA_MISMATCH' };
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          payment.id,
          status.status,
          status.rawStatus,
          status.approvedAt,
          status.expiresAt,
          status.orderClosure,
          status.approvalTimestampInvalid,
        ]),
      )
      .digest('hex');
    const event = await this.createOrReadPaymentEvent({
      paymentId: payment.id,
      provider: payment.provider,
      providerEventId: `expiry-${key}`,
      eventType: 'PAYMENT_EXPIRY_RECHECK',
      payload: { source: 'EXPIRY_WORKER', status: status.status },
    });
    try {
      await this.processGatewayUpdate(event.id, status, observedAt);
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      const row = await this.prisma.payment.findUnique({
        where: { id: payment.id },
      });
      if (!metadataObject(row?.metadata).approvedWithoutTicket) throw error;
    }
    const updated = await this.prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      include: { purchase: true },
    });
    const manual = metadataObject(updated.metadata).approvalEvidenceReview;
    if (
      manual === 'APPROVED_WITHOUT_TICKET' ||
      manual === 'APPROVAL_WINDOW_UNCERTAIN'
    )
      return { outcome: 'MANUAL', reason: manual };
    if (
      updated.purchase.status === PurchaseStatus.PAID ||
      updated.purchase.status === PurchaseStatus.CANCELLED ||
      updated.purchase.status === PurchaseStatus.EXPIRED
    ) {
      if (updated.purchase.status === PurchaseStatus.PAID)
        await this.instantPrizes.detectForPurchase(updated.purchaseId);
      return { outcome: 'RESOLVED' };
    }
    return {
      outcome: 'RETRY',
      reason: manual === 'EVIDENCE_PENDING' ? manual : 'GATEWAY_PENDING',
    };
  }

  private acknowledgedPixExpiry(
    gateway: GatewayPaymentResult,
    reserve: Date,
    observed: Date,
  ) {
    const expiry = gateway.expiresAt;
    if (
      gateway.method !== PaymentMethod.PIX ||
      !expiry ||
      !Number.isFinite(expiry.getTime()) ||
      expiry > reserve ||
      (gateway.issuedAt &&
        expiry.getTime() - gateway.issuedAt.getTime() < 30 * 60 * 1000) ||
      expiry.getTime() > observed.getTime() + 31 * 60 * 1000
    )
      return undefined;
    return expiry;
  }

  private pixExpiry(metadata: unknown, reserve: Date | null) {
    const date = absoluteProviderDate(
      metadataObject(metadata).providerPixExpiresAt,
    );
    return date && reserve && date <= reserve ? date : null;
  }

  private async applyNonApprovedStatus(
    transaction: Prisma.TransactionClient,
    payment: Prisma.PaymentGetPayload<{
      include: { purchase: { include: { tickets: true } }; campaign: true };
    }>,
    gateway: GatewayPaymentResult,
  ) {
    const closing =
      gateway.status === PaymentStatus.CANCELLED
        ? PaymentStatus.CANCELLED
        : gateway.status === PaymentStatus.EXPIRED
          ? PaymentStatus.EXPIRED
          : undefined;
    if (closing) {
      if (gateway.orderClosure !== closing)
        throw new ConflictException(
          'Encerramento da ordem não confirmado. A reserva continua protegida.',
        );
      await this.requireSinglePaymentAttempt(transaction, payment);
    }
    const terminal = closing || gateway.status === PaymentStatus.REJECTED;
    await transaction.payment.update({
      where: { id: payment.id },
      data: {
        status: gateway.status,
        failureReason: gateway.failureReason,
        activePurchaseKey: terminal ? null : payment.purchaseId,
        rejectedAt:
          gateway.status === PaymentStatus.REJECTED ? new Date() : undefined,
        cancelledAt:
          gateway.status === PaymentStatus.CANCELLED ? new Date() : undefined,
      },
    });
    if (closing) {
      await this.releasePurchase(
        transaction,
        payment.purchaseId,
        gateway.status === PaymentStatus.EXPIRED
          ? PurchaseStatus.EXPIRED
          : PurchaseStatus.CANCELLED,
        {
          id: payment.id,
          providerPaymentId: gateway.providerPaymentId,
          status: closing,
        },
      );
    }
  }

  private async requireSinglePaymentAttempt(
    tx: Pick<Prisma.TransactionClient, 'payment'>,
    current: { id: string; purchaseId: string },
  ) {
    const other = await tx.payment.count({
      where: { purchaseId: current.purchaseId, id: { not: current.id } },
    });
    if (other > 0)
      throw new ConflictException(
        'Há outras tentativas de pagamento. A reserva continua retida para conciliação.',
      );
  }

  private async releasePurchase(
    transaction: Prisma.TransactionClient,
    purchaseId: string,
    status: PurchaseStatus,
    closure: ClosedProviderAttempt,
  ) {
    const purchase = await transaction.purchase.findUnique({
      where: { id: purchaseId },
      include: { campaign: true },
    });
    if (!purchase || purchase.status === PurchaseStatus.PAID) return;
    const released = await transaction.ticket.deleteMany({
      where: { purchaseId, status: TicketStatus.RESERVED },
    });
    await transaction.purchase.update({
      where: { id: purchaseId },
      data: {
        status,
        cancelledAt:
          status === PurchaseStatus.CANCELLED ? new Date() : undefined,
      },
    });
    await releaseUnusedCouponCapacity(transaction, [purchaseId], closure);
    await transaction.campaign.update({
      where: { id: purchase.campaignId },
      data: {
        reservedNumbers: Math.max(
          0,
          purchase.campaign.reservedNumbers - released.count,
        ),
      },
    });
  }

  private async findOwned(id: string, buyerId: string) {
    const payment = await this.prisma.payment.findFirst({
      where: { id, buyerId },
      include: paymentInclude,
    });
    if (!payment) throw new NotFoundException('Pagamento não encontrado.');
    return payment;
  }

  private ensureBuyer(user: AuthenticatedUser) {
    if (user.role !== UserRole.BUYER) {
      throw new ForbiddenException('Acesso exclusivo do comprador.');
    }
  }

  private assertPaymentOperable(
    campaign: { publicationBlocked?: boolean },
    metadata: unknown,
  ) {
    assertCampaignOperable(campaign);
    if (blockedPaymentReview(metadata))
      throw new ConflictException('Pagamento indisponível para análise.');
  }

  private sanitize(payment: PaymentPayload) {
    const { publicationBlocked, ...campaign } = payment.purchase.campaign;
    const held = publicationBlocked || blockedPaymentReview(payment.metadata);
    const now = new Date();
    const pixExpiresAt = this.pixExpiry(
      payment.metadata,
      payment.purchase.expiresAt,
    );
    const hidePaymentCode =
      held ||
      (payment.method === PaymentMethod.PIX &&
        (!pixExpiresAt ||
          pixExpiresAt <= now ||
          !(
            [PaymentStatus.PENDING, PaymentStatus.PROCESSING] as PaymentStatus[]
          ).includes(payment.status)));
    const profileComplete = !payment.purchase.buyer?.email?.endsWith(
      '@temporary.sortex.local',
    );
    return {
      id: payment.id,
      purchaseId: payment.purchaseId,
      provider: payment.provider,
      providerPaymentId: payment.providerPaymentId,
      method: payment.method,
      status: payment.status,
      amount: Number(payment.amount),
      platformFee: Number(payment.platformFee),
      gatewayFee: Number(payment.gatewayFee),
      netAmount: Number(payment.netAmount),
      currency: payment.currency,
      pixQrCode: hidePaymentCode ? null : payment.pixQrCode,
      pixQrCodeBase64: hidePaymentCode ? null : payment.pixQrCodeBase64,
      pixCopyPaste: hidePaymentCode ? null : payment.pixCopyPaste,
      boletoUrl: hidePaymentCode ? null : payment.boletoUrl,
      cardLastFour: payment.cardLastFour,
      cardBrand: payment.cardBrand,
      installments: payment.installments,
      expiresAt: payment.expiresAt,
      pixExpiresAt,
      serverNow: now,
      approvedAt: payment.approvedAt,
      rejectedAt: payment.rejectedAt,
      failureReason: payment.failureReason,
      createdAt: payment.createdAt,
      profileComplete,
      purchase: {
        id: payment.purchase.id,
        status: payment.purchase.status,
        quantity: payment.purchase.quantity,
        subtotal: Number(payment.purchase.subtotal),
        discount: Number(payment.purchase.discount),
        total: Number(payment.purchase.total),
        confirmedAt: payment.purchase.confirmedAt,
        expiresAt: payment.purchase.expiresAt,
        tickets:
          payment.status === PaymentStatus.APPROVED && profileComplete
            ? payment.purchase.tickets.map((ticket) => ({
                number: ticket.number,
                status: ticket.status,
              }))
            : [],
        campaign,
      },
    };
  }

  private jsonObject(value: Prisma.JsonValue | null) {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : {};
  }

  private safeError(error: unknown) {
    if (error instanceof Error) return error.message.slice(0, 500);
    if (
      error &&
      typeof error === 'object' &&
      'errors' in error &&
      Array.isArray(error.errors)
    ) {
      const providerErrors = error.errors as unknown[];
      const codes = providerErrors
        .map((item) => {
          if (!item || typeof item !== 'object' || !('code' in item)) return '';
          const code = (item as { code?: unknown }).code;
          return typeof code === 'string' ? code : '';
        })
        .filter(Boolean)
        .slice(0, 5);
      if (codes.length)
        return `Mercado Pago: ${codes.join(', ')}`.slice(0, 500);
    }
    return 'Erro não identificado no provider.';
  }

  private auditPayment(
    paymentId: string,
    user: AuthenticatedUser,
    action: string,
    previousStatus: PaymentStatus,
    newStatus: PaymentStatus,
  ) {
    return this.prisma.auditLog.create({
      data: {
        entityType: 'PAYMENT',
        entityId: paymentId,
        action,
        actorUserId: user.id,
        actorRole: user.role,
        previousData: { status: previousStatus },
        newData: { status: newStatus },
        metadata: { source: 'BUYER_API' },
      },
    });
  }
}

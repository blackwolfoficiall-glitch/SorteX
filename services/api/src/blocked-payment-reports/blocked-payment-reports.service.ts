import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { PrismaService } from '../prisma/prisma.service';
import {
  csvField,
  readReportQuery,
  reportStatus,
  reportText,
  reportTime,
  reviewAgeDays,
  reviewStatuses,
} from './blocked-report-policy';

const fields = {
  paymentId: true,
  phase: true,
  status: true,
  blockedAt: true,
  revision: true,
  payment: {
    select: {
      purchaseId: true,
      amount: true,
      currency: true,
      campaign: { select: { id: true, title: true } },
    },
  },
} satisfies Prisma.BlockedPaymentReviewSelect;

const orderBy = [
  { blockedAt: { sort: 'desc', nulls: 'last' } },
  { paymentId: 'asc' },
] satisfies Prisma.BlockedPaymentReviewOrderByWithRelationInput[];
const historyAction = 'BLOCKED_PAYMENT_INFORMATIONAL_REVIEW_UPDATED';
const dayMs = 86_400_000;

type Row = Prisma.BlockedPaymentReviewGetPayload<{ select: typeof fields }>;
const display = (
  { payment, ...row }: Row,
  now: Date,
  warningDays: number | null,
) => {
  const daysInReview = row.blockedAt
    ? Math.max(0, Math.floor((now.getTime() - row.blockedAt.getTime()) / dayMs))
    : null;
  return {
    ...row,
    ...payment,
    amount: payment.amount.toFixed(2),
    daysInReview,
    overdue:
      row.status !== 'REVIEWED' &&
      row.phase === 'PROVIDER_CLOSURE_REQUIRED' &&
      warningDays != null &&
      daysInReview != null &&
      daysInReview >= warningDays,
  };
};

@Injectable()
export class BlockedPaymentReportsService {
  constructor(private readonly prisma: PrismaService) {}

  private async filters(input: Record<string, unknown>) {
    const filter = readReportQuery(input);
    const where: Prisma.BlockedPaymentReviewWhereInput = {
      phase: filter.phase,
      status: filter.status,
      ...(filter.campaignId && { payment: { campaignId: filter.campaignId } }),
    };
    if (filter.from || filter.to) {
      const [limits] = await this.prisma.$queryRaw<
        { start: Date | null; end: Date | null }[]
      >`
        SELECT (
          (${filter.from ?? null}::date::timestamp AT TIME ZONE 'America/Sao_Paulo')
          AT TIME ZONE 'UTC'
        ) AS start, (
          ((${filter.to ?? null}::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo')
          AT TIME ZONE 'UTC'
        ) AS "end"
      `;
      where.blockedAt = {
        gte: limits.start ?? undefined,
        lt: limits.end ?? undefined,
      };
    }
    return { where, page: filter.page };
  }

  async list(input: Record<string, unknown>) {
    const { where, page } = await this.filters(input);
    const now = new Date();
    const warningDays = reviewAgeDays();
    const pageSize = 25;
    const overdueFilter =
      warningDays === null
        ? null
        : ({
            AND: [
              where,
              {
                phase: 'PROVIDER_CLOSURE_REQUIRED',
                status: { not: 'REVIEWED' },
                blockedAt: {
                  lte: new Date(now.getTime() - warningDays * dayMs),
                },
              },
            ],
          } satisfies Prisma.BlockedPaymentReviewWhereInput);

    // A single read snapshot keeps the aggregates aligned with the current page.
    const data = await this.prisma.$transaction(
      async (tx) => {
        const [items, count, overdue] = await Promise.all([
          tx.blockedPaymentReview.findMany({
            where,
            orderBy,
            skip: (page - 1) * pageSize,
            take: pageSize,
            select: fields,
          }),
          tx.blockedPaymentReview.count({ where }),
          overdueFilter
            ? tx.blockedPaymentReview.count({ where: overdueFilter })
            : null,
        ]);

        // Group amounts by phase and currency using exact-decimal arithmetic, not
        // contact details, wallet amounts, or settlements.
        const matching = await tx.payment.groupBy({
          by: ['currency'],
          where: {
            campaignBlockReview: {
              is: { ...where, phase: 'PROVIDER_CLOSURE_REQUIRED' },
            },
          },
          _sum: { amount: true },
          _count: { _all: true },
          orderBy: { currency: 'asc' },
        });
        const confirmed = await tx.payment.groupBy({
          by: ['currency'],
          where: {
            campaignBlockReview: {
              is: { ...where, phase: 'CONFIRMED_REVIEW' },
            },
          },
          _sum: { amount: true },
          _count: { _all: true },
          orderBy: { currency: 'asc' },
        });
        const totals = [
          ...(!where.phase || where.phase === 'PROVIDER_CLOSURE_REQUIRED'
            ? matching.map((row) => ({
                phase: 'PROVIDER_CLOSURE_REQUIRED',
                currency: row.currency,
                amount: row._sum.amount?.toFixed(2) ?? '0.00',
                count: row._count._all,
              }))
            : []),
          ...(!where.phase || where.phase === 'CONFIRMED_REVIEW'
            ? confirmed.map((row) => ({
                phase: 'CONFIRMED_REVIEW',
                currency: row.currency,
                amount: row._sum.amount?.toFixed(2) ?? '0.00',
                count: row._count._all,
              }))
            : []),
        ];
        return {
          items: items.map((row) => display(row, now, warningDays)),
          count,
          overdue,
          totals,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    return { ...data, page, pageSize, warningDays };
  }

  async history(paymentId: string) {
    const record = await this.prisma.blockedPaymentReview.findUnique({
      where: { paymentId },
      select: { revision: true, phase: true, status: true },
    });
    if (!record) throw new NotFoundException('Análise não encontrada.');
    const history = await this.prisma.auditLog.findMany({
      where: {
        entityType: 'PAYMENT',
        entityId: paymentId,
        action: historyAction,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 100,
      select: {
        id: true,
        createdAt: true,
        newData: true,
        actor: { select: { name: true } },
      },
    });
    return {
      ...record,
      history: history.map(({ actor, newData, ...item }) => {
        const payload =
          newData && typeof newData === 'object' && !Array.isArray(newData)
            ? newData
            : {};
        return {
          ...item,
          actor: actor?.name ?? 'Operador não identificado',
          status: typeof payload.status === 'string' ? payload.status : null,
          note: typeof payload.note === 'string' ? payload.note : null,
        };
      }),
    };
  }

  async update(
    paymentId: string,
    input: Record<string, unknown>,
    actor: AuthenticatedUser,
  ) {
    const status = input.status;
    const revision = input.revision;
    const rawNote = input.note;
    if (
      typeof status !== 'string' ||
      !reviewStatuses.some((entry) => entry === status) ||
      !Number.isSafeInteger(revision) ||
      Number(revision) < 0 ||
      (rawNote !== undefined &&
        (typeof rawNote !== 'string' ||
          rawNote.length > 1000 ||
          rawNote.includes('\0')))
    )
      throw new BadRequestException('Dados da análise inválidos.');
    const note = typeof rawNote === 'string' ? rawNote.trim() : '';
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.blockedPaymentReview.findUnique({
        where: { paymentId },
        select: { status: true, revision: true },
      });
      if (!before) throw new NotFoundException('Análise não encontrada.');
      if (before.revision !== revision)
        throw new ConflictException(
          'Esta análise mudou. Atualize antes de editar.',
        );
      if (before.status === status && !note)
        throw new BadRequestException(
          'Informe uma mudança de situação ou observação.',
        );
      const updated = await tx.blockedPaymentReview.updateMany({
        where: { paymentId, revision: before.revision },
        data: { status, revision: { increment: 1 } },
      });
      if (updated.count !== 1)
        throw new ConflictException(
          'Esta análise mudou. Atualize antes de editar.',
        );
      await tx.auditLog.create({
        data: {
          entityType: 'PAYMENT',
          entityId: paymentId,
          action: historyAction,
          actorUserId: actor.id,
          actorRole: actor.role,
          previousData: { status: before.status },
          newData: { status, note: note || null },
        },
      });
      return { status, revision: before.revision + 1 };
    });
  }

  async export(input: Record<string, unknown>) {
    const { where } = await this.filters(input);
    const rows = await this.prisma.blockedPaymentReview.findMany({
      where,
      orderBy,
      select: fields,
      take: 10_001,
    });
    if (rows.length > 10_000)
      throw new BadRequestException(
        'Use filtros mais específicos para exportar até 10.000 registros.',
      );
    const columns = [
      'Pagamento',
      'Pedido',
      'Campanha',
      'Classificação',
      'Situação',
      'Registro de bloqueio (Brasília)',
      'Dias em análise',
      'Valor informado',
      'Moeda',
    ];
    return (
      '\ufeff' +
      [
        columns,
        ...rows.map((item) => {
          const row = display(item, new Date(), null);
          return [
            row.paymentId,
            row.purchaseId,
            row.campaign.title,
            reportText(row.phase),
            reportStatus(row.status),
            reportTime(row.blockedAt),
            row.daysInReview?.toString() ?? '',
            row.amount.replace('.', ','),
            row.currency,
          ];
        }),
      ]
        .map((values) => values.map(csvField).join(';'))
        .join('\r\n') +
      '\r\n'
    );
  }

  async organizer(campaignId: string, organizerId: string, pageInput: unknown) {
    const campaign = await this.prisma.campaign.findFirst({
      where: { id: campaignId, organizerId, publicationBlocked: true },
      select: { title: true },
    });
    if (!campaign)
      throw new NotFoundException('Campanha bloqueada não encontrada.');
    const where: Prisma.BlockedPaymentReviewWhereInput = {
      payment: {
        campaignId,
        campaign: { organizerId, publicationBlocked: true },
      },
    };
    const page = readReportQuery({ page: pageInput }).page;
    const pageSize = 25;
    const [rows, count] = await Promise.all([
      this.prisma.blockedPaymentReview.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy,
        select: fields,
      }),
      this.prisma.blockedPaymentReview.count({ where }),
    ]);
    return {
      campaign: campaign.title,
      page,
      pageSize,
      count,
      items: rows.map(({ payment, phase, status, blockedAt }) => ({
        purchaseId: payment.purchaseId,
        amount: payment.amount.toFixed(2),
        currency: payment.currency,
        phase,
        status,
        blockedAt,
      })),
    };
  }
}

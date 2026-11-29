import {
  assertCampaignOperable,
  lockCampaignOperation,
} from '../common/campaign-operational-lock';
import { campaignDrawInstant } from '../campaigns/campaign-sales-window';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CampaignDrawStatus,
  CampaignStatus,
  LotteryDrawStatus,
  LotterySourceType,
  Prisma,
  PurchaseStatus,
  TicketStatus,
  UserRole,
  WinnerStatus,
} from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import {
  CAIXA_FEDERAL_ENDPOINT,
  CaixaFederalResultsService,
  FEDERAL_EXTRACTION_PATTERN,
} from './caixa-federal-results.service';
import { AuditHashService } from './audit-hash.service';
import {
  auditedManualLotteryIds,
  lockLottery,
  MANUAL_LOTTERY_VERIFIED,
  manualLotteryProof,
  trustedLottery,
  trustedLotteryFilter,
} from './lottery-review-proof';
import {
  DrawRuleDefinition,
  DrawRuleEngineService,
} from './draw-rule-engine.service';
import {
  ConfirmReceiptDto,
  CreateLotteryDrawDto,
  ExecuteDrawDto,
  SimulateRuleDto,
  UpdateWinnerDto,
} from './dto/draw.dto';

@Injectable()
export class DrawsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly engine: DrawRuleEngineService,
    private readonly hashes: AuditHashService,
    private readonly caixa: CaixaFederalResultsService,
  ) {}

  simulateRule(dto: SimulateRuleDto) {
    return this.engine.evaluate(dto.ruleDefinition, {
      prizes: dto.prizes,
      totalNumbers: dto.totalNumbers,
    });
  }

  async createLotteryDraw(user: AuthenticatedUser, dto: CreateLotteryDrawDto) {
    this.assertFivePrizes(dto);
    if (dto.sourceType === LotterySourceType.OFFICIAL_API)
      throw new BadRequestException(
        'Use a importação oficial para registrar uma resposta da CAIXA.',
      );
    return this.prisma.$transaction(async (tx) => {
      const draw = await tx.lotteryDraw.create({
        data: {
          ...dto,
          drawDate: new Date(dto.drawDate),
          enteredByUserId: user.id,
          status: LotteryDrawStatus.PENDING_REVIEW,
        },
      });
      await this.audit(
        'LotteryDraw',
        draw.id,
        'CREATED',
        user,
        undefined,
        draw,
        tx,
      );
      return draw;
    });
  }
  async importCaixaLotteryDraw(
    user: AuthenticatedUser,
    extractionNumber: string,
  ) {
    const existing = await this.prisma.lotteryDraw.findUnique({
      where: {
        lotteryName_extractionNumber: {
          lotteryName: 'Loteria Federal',
          extractionNumber,
        },
      },
      select: { id: true },
    });
    if (existing)
      throw new ConflictException('Esta extração já está cadastrada.');
    const record = await this.caixa.fetchExtraction(extractionNumber);
    const [firstPrize, secondPrize, thirdPrize, fourthPrize, fifthPrize] =
      record.prizes;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const draw = await tx.lotteryDraw.create({
          data: {
            provider: 'LOTERIA_FEDERAL',
            lotteryName: 'Loteria Federal',
            extractionNumber: record.extractionNumber,
            drawDate: record.drawDate,
            firstPrize,
            secondPrize,
            thirdPrize,
            fourthPrize,
            fifthPrize,
            sourcePrizes: record.sourcePrizes,
            sourceUrl: record.sourceUrl,
            sourceDocumentHash: record.sourceDocumentHash,
            sourceType: LotterySourceType.OFFICIAL_API,
            enteredByUserId: user.id,
            status: LotteryDrawStatus.PENDING_REVIEW,
          },
        });
        await this.audit(
          'LotteryDraw',
          draw.id,
          'IMPORTED_CAIXA',
          user,
          undefined,
          draw,
          tx,
        );
        return draw;
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      )
        throw new ConflictException('Esta extração já está cadastrada.');
      throw error;
    }
  }

  async listLotteryDraws() {
    const [records, verified] = await Promise.all([
      this.prisma.lotteryDraw.findMany({ orderBy: { drawDate: 'desc' } }),
      auditedManualLotteryIds(this.prisma),
    ]);
    const eligible = new Set(verified);
    return records.map((record) => ({
      ...record,
      ...(record.sourceType !== LotterySourceType.OFFICIAL_API && {
        manualReviewConfirmed: eligible.has(record.id),
      }),
    }));
  }
  async getLotteryDraw(id: string) {
    const item = await this.prisma.lotteryDraw.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Extração não encontrada.');
    return item;
  }
  async updateLotteryDraw(
    id: string,
    user: AuthenticatedUser,
    dto: Partial<CreateLotteryDrawDto>,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const current = await lockLottery(tx, id);
      if (
        current.status === LotteryDrawStatus.LOCKED ||
        current.status === LotteryDrawStatus.VERIFIED
      )
        throw new ConflictException(
          'Resultado já revisado não pode ser editado. Rejeite-o antes de corrigir.',
        );
      if (
        current.sourceType === LotterySourceType.OFFICIAL_API ||
        dto.sourceType === LotterySourceType.OFFICIAL_API
      )
        throw new ConflictException(
          'Registros importados da CAIXA não podem ser editados manualmente. Use a revisão administrativa.',
        );
      this.assertFivePrizes({ ...current, ...dto });
      const next = await tx.lotteryDraw.update({
        where: { id },
        data: {
          provider: dto.provider,
          lotteryName: dto.lotteryName,
          extractionNumber: dto.extractionNumber,
          drawDate: dto.drawDate ? new Date(dto.drawDate) : undefined,
          drawTime: dto.drawTime,
          firstPrize: dto.firstPrize,
          secondPrize: dto.secondPrize,
          thirdPrize: dto.thirdPrize,
          fourthPrize: dto.fourthPrize,
          fifthPrize: dto.fifthPrize,
          sourceUrl: dto.sourceUrl,
          sourceType: dto.sourceType,
          notes: dto.notes,
          // Record a preparer even for a historical row whose author is absent.
          enteredByUserId: current.enteredByUserId ?? user.id,
          status: LotteryDrawStatus.PENDING_REVIEW,
          reviewedByUserId: null,
          reviewedAt: null,
        },
      });
      await this.audit('LotteryDraw', id, 'UPDATED', user, current, next, tx);
      return next;
    });
  }

  async reviewLotteryDraw(
    id: string,
    user: AuthenticatedUser,
    status: LotteryDrawStatus,
    reason?: string,
  ) {
    if (!reason?.trim())
      throw new BadRequestException('Justificativa obrigatória.');
    const justification = reason.trim();
    return this.prisma.$transaction(async (tx) => {
      const current = await lockLottery(tx, id);
      if (current.status === LotteryDrawStatus.LOCKED)
        throw new ConflictException('Resultado já está bloqueado.');
      const manual = current.sourceType !== LotterySourceType.OFFICIAL_API;
      if (status === LotteryDrawStatus.LOCKED) {
        if (current.status !== LotteryDrawStatus.VERIFIED)
          throw new ConflictException(
            'Verifique a extração antes de bloquear alterações.',
          );
        await trustedLottery(tx, id);
      } else if (status === LotteryDrawStatus.VERIFIED) {
        if (
          current.status !== LotteryDrawStatus.PENDING_REVIEW &&
          !(manual && current.status === LotteryDrawStatus.VERIFIED)
        )
          throw new ConflictException(
            'A extração não está pendente de revisão.',
          );
        if (manual) {
          if (!current.enteredByUserId)
            throw new ConflictException(
              'O cadastro não identifica quem registrou a extração. Revise o registro antes de aprovar.',
            );
          const participated =
            current.enteredByUserId === user.id ||
            !!(await tx.auditLog.findFirst({
              where: {
                entityType: 'LotteryDraw',
                entityId: id,
                action: { in: ['CREATED', 'UPDATED'] },
                actorUserId: user.id,
              },
              select: { id: true },
            }));
          if (participated)
            throw new ForbiddenException(
              'Outra pessoa deve revisar esta extração: quem cadastrou ou editou não pode aprovar.',
            );
          if (
            current.status === LotteryDrawStatus.VERIFIED &&
            (await tx.lotteryDraw.count({
              where: { id, ...(await trustedLotteryFilter(tx, id)) },
            }))
          )
            throw new ConflictException(
              'A extração já tem revisão independente.',
            );
        }
        this.assertFivePrizes(current);
        if (
          !manual &&
          (!current.sourceDocumentHash || !Array.isArray(current.sourcePrizes))
        )
          throw new ConflictException(
            'A resposta oficial não tem comprovação de origem.',
          );
      } else if (
        status !== LotteryDrawStatus.REJECTED ||
        !(
          [
            LotteryDrawStatus.PENDING_REVIEW,
            LotteryDrawStatus.VERIFIED,
          ] as LotteryDrawStatus[]
        ).includes(current.status)
      ) {
        throw new ConflictException(
          'Esta extração não admite a transição solicitada.',
        );
      }

      const next = await tx.lotteryDraw.update({
        where: { id },
        data: {
          status,
          ...(status !== LotteryDrawStatus.LOCKED && {
            reviewedByUserId: user.id,
            reviewedAt: new Date(),
            notes: justification,
          }),
        },
      });
      await this.audit(
        'LotteryDraw',
        id,
        manual && status === LotteryDrawStatus.VERIFIED
          ? MANUAL_LOTTERY_VERIFIED
          : status,
        user,
        current,
        manual && status === LotteryDrawStatus.VERIFIED
          ? manualLotteryProof(next)
          : status === LotteryDrawStatus.LOCKED
            ? { ...next, lockReason: justification }
            : next,
        tx,
      );
      return next;
    });
  }

  async simulateCampaign(
    id: string,
    user: AuthenticatedUser,
    lotteryDrawId: string,
  ) {
    const { campaign, lottery, rule } = await this.loadExecution(
      id,
      user,
      lotteryDrawId,
      false,
    );
    const result = this.engine.evaluate(rule, {
      prizes: this.prizes(lottery),
      totalNumbers: campaign.totalNumbers,
    });
    const ticket = await this.prisma.ticket.findUnique({
      where: {
        campaignId_number: {
          campaignId: id,
          number: Number(result.normalizedResult),
        },
      },
    });
    return {
      ...result,
      lotteryDrawId,
      ticketSold: ticket?.status === TicketStatus.SOLD,
      createsWinner: false,
    };
  }

  async executeCampaign(
    id: string,
    user: AuthenticatedUser,
    dto: ExecuteDrawDto,
  ) {
    const existing = await this.prisma.campaignDraw.findUnique({
      where: { campaignId: id },
    });
    if (existing)
      throw new ConflictException(
        'Esta campanha já possui uma execução registrada.',
      );
    const { campaign, lottery, rule } = await this.loadExecution(
      id,
      user,
      dto.lotteryDrawId,
      true,
    );
    const result = this.engine.evaluate(rule, {
      prizes: this.prizes(lottery),
      totalNumbers: campaign.totalNumbers,
    });
    const ticket = await this.resolveTicket(
      id,
      Number(result.normalizedResult),
      campaign.unsoldNumberPolicy,
    );
    const snapshot = {
      ...result,
      lottery: {
        id: lottery.id,
        extractionNumber: lottery.extractionNumber,
        drawDate: lottery.drawDate.toISOString(),
        prizes: this.prizes(lottery),
        ...(lottery.sourcePrizes && {
          sourcePrizes: lottery.sourcePrizes,
          sourceUrl: lottery.sourceUrl,
          sourceDocumentHash: lottery.sourceDocumentHash,
        }),
      },
      ticketId: ticket?.id ?? null,
      policy: campaign.unsoldNumberPolicy,
    };
    const facts = {
      campaignId: id,
      lotteryDrawId: lottery.id,
      ruleSnapshot: rule as unknown as Prisma.InputJsonValue,
      resultSnapshot: snapshot,
      winningNumber: result.rawResult,
      normalizedWinningNumber: result.normalizedResult,
      executedAt: new Date(),
    };
    const draw = await this.prisma.$transaction(async (tx) => {
      assertCampaignOperable(await lockCampaignOperation(tx, id));
      await lockLottery(tx, lottery.id);
      const stillTrusted = await trustedLottery(tx, lottery.id);
      if (
        stillTrusted.updatedAt.getTime() !== lottery.updatedAt.getTime() ||
        JSON.stringify(this.prizes(stillTrusted)) !==
          JSON.stringify(this.prizes(lottery))
      )
        throw new ConflictException(
          'O resultado da extração mudou. Execute a prévia novamente.',
        );
      const created = await tx.campaignDraw.create({
        data: {
          ...facts,
          ruleTemplateId: campaign.drawRuleTemplateId,
          status: CampaignDrawStatus.PENDING_CONFIRMATION,
          executedByUserId: user.id,
          auditHash: this.hashes.drawHash(facts),
          auditHashVersion: this.hashes.algorithmVersion,
          notes: dto.notes,
        },
      });
      await this.audit(
        'CampaignDraw',
        created.id,
        'EXECUTED',
        user,
        undefined,
        created,
        tx,
      );
      return created;
    });
    return { ...draw, preview: snapshot, requiresManualReview: !ticket };
  }

  async confirmCampaign(id: string, user: AuthenticatedUser, notes?: string) {
    const draw = await this.prisma.campaignDraw.findUnique({
      where: { campaignId: id },
      include: { campaign: true },
    });
    if (!draw) throw new NotFoundException('Execução não encontrada.');
    this.assertOwner(draw.campaign.organizerId, user);
    assertCampaignOperable(draw.campaign);
    if (draw.status === CampaignDrawStatus.CONFIRMED)
      throw new ConflictException('Sorteio já confirmado.');
    if (draw.status !== CampaignDrawStatus.PENDING_CONFIRMATION)
      throw new BadRequestException('Execução não pode ser confirmada.');
    // Existing v1 proofs did not persist their input timestamp; do not
    // reinterpret or rewrite them as though they were reproducible.
    if (
      draw.auditHashVersion !== null &&
      (draw.auditHashVersion !== this.hashes.algorithmVersion ||
        this.hashes.drawHash(draw) !== draw.auditHash)
    )
      throw new ConflictException(
        'A verificação de integridade da apuração falhou. Revise o registro antes de confirmar.',
      );
    const snapshot = draw.resultSnapshot as Record<string, unknown>;
    const ticketId =
      typeof snapshot.ticketId === 'string' ? snapshot.ticketId : null;
    if (!ticketId)
      throw new BadRequestException(
        'A política publicada exige revisão manual porque não há título vendido para o número calculado.',
      );
    const token = randomBytes(32).toString('hex');
    const verification = randomBytes(8).toString('hex').toUpperCase();
    return this.prisma.$transaction(async (tx) => {
      assertCampaignOperable(await lockCampaignOperation(tx, id));
      if (draw.auditHashVersion !== null && !draw.lotteryDrawId)
        throw new ConflictException(
          'A extração da apuração não foi encontrada. Revise antes de confirmar.',
        );
      if (draw.lotteryDrawId) {
        await lockLottery(tx, draw.lotteryDrawId);
        const lottery = await trustedLottery(tx, draw.lotteryDrawId);
        if (draw.auditHashVersion !== null)
          this.assertSameLotterySnapshot(snapshot.lottery, lottery);
      }
      const ticket = await tx.ticket.findFirst({
        where: { id: ticketId, campaignId: id, status: TicketStatus.SOLD },
        include: { buyer: true, purchase: true },
      });
      if (!ticket)
        throw new ConflictException('Título vencedor não está vendido.');
      const winner = await tx.winner.create({
        data: {
          campaignId: id,
          campaignDrawId: draw.id,
          ticketId: ticket.id,
          purchaseId: ticket.purchaseId,
          buyerId: ticket.buyerId,
          prizeType: 'MAIN_PRIZE',
          prizeName: draw.campaign.mainPrizeName ?? 'Prêmio principal',
          prizeDescription: draw.campaign.mainPrizeDescription,
          prizeValue: draw.campaign.estimatedPrizeValue,
          winningNumber: String(ticket.number).padStart(
            String(draw.campaign.totalNumbers - 1).length,
            '0',
          ),
          confirmationToken: token,
          confirmationTokenExpiresAt: new Date(Date.now() + 30 * 86400000),
          publicVerificationCode: verification,
          publicDisplayName: this.maskName(ticket.buyer.name),
          publicCity: ticket.buyer.city,
        },
      });
      const transition = await tx.campaignDraw.updateMany({
        where: { id: draw.id, status: CampaignDrawStatus.PENDING_CONFIRMATION },
        data: {
          status: CampaignDrawStatus.CONFIRMED,
          confirmedByUserId: user.id,
          confirmedAt: new Date(),
          notes: notes ?? draw.notes,
        },
      });
      if (transition.count !== 1)
        throw new ConflictException(
          'A apuração mudou durante a confirmação. Atualize antes de tentar novamente.',
        );
      const confirmed = await tx.campaignDraw.findUniqueOrThrow({
        where: { id: draw.id },
      });
      await tx.campaign.update({
        where: { id },
        data: { status: CampaignStatus.DRAWN },
      });
      await tx.auditLog.create({
        data: {
          entityType: 'CampaignDraw',
          entityId: draw.id,
          action: 'CONFIRMED',
          actorUserId: user.id,
          actorRole: user.role,
          newData: { winnerId: winner.id, auditHash: draw.auditHash },
        },
      });
      return { draw: confirmed, winner };
    });
  }

  async getCampaignDraw(id: string, user: AuthenticatedUser) {
    const draw = await this.prisma.campaignDraw.findUnique({
      where: { campaignId: id },
      include: { campaign: true, winners: true, lotteryDraw: true },
    });
    if (!draw) throw new NotFoundException('Sorteio não encontrado.');
    this.assertOwner(draw.campaign.organizerId, user);
    return draw;
  }
  async getAudit(id: string, user: AuthenticatedUser) {
    const draw = await this.getCampaignDraw(id, user);
    return this.prisma.auditLog.findMany({
      where: {
        OR: [
          { entityType: 'CampaignDraw', entityId: draw.id },
          { entityType: 'Campaign', entityId: id },
        ],
      },
      orderBy: { createdAt: 'asc' },
    });
  }
  async lookupManualWinner(
    campaignId: string,
    user: AuthenticatedUser,
    rawNumber: string,
  ) {
    const campaign = await this.authorizedCampaign(campaignId, user);
    assertCampaignOperable(campaign);
    let normalized: number;
    try {
      normalized = this.normalizeLookupNumber(rawNumber, campaign.totalNumbers);
    } catch (cause) {
      await this.recordWinnerLookup(
        campaignId,
        user,
        'MANUAL',
        rawNumber,
        null,
        false,
      );
      throw cause;
    }
    const ticket = await this.winnerTicket(campaignId, normalized);
    await this.recordWinnerLookup(
      campaignId,
      user,
      'MANUAL',
      rawNumber,
      normalized,
      Boolean(ticket),
    );
    if (!ticket)
      throw new NotFoundException(
        'Nenhum participante encontrado para este número.',
      );
    return this.winnerLookupPayload(campaign, ticket, 'MANUAL', normalized);
  }

  async lookupAutomaticWinner(campaignId: string, user: AuthenticatedUser) {
    const campaign = await this.authorizedCampaign(campaignId, user);
    assertCampaignOperable(campaign);
    const existing = await this.prisma.campaignDraw.findUnique({
      where: { campaignId },
      include: { lotteryDraw: true },
    });
    let calculatedNumber: number;
    let lotteryDrawId: string | null = existing?.lotteryDrawId ?? null;
    if (existing) {
      if (existing.status !== CampaignDrawStatus.CONFIRMED) {
        if (existing.auditHashVersion !== null && !existing.lotteryDrawId)
          throw new ConflictException(
            'A extração da apuração não foi encontrada.',
          );
        if (existing.lotteryDrawId) {
          const lottery = await trustedLottery(
            this.prisma,
            existing.lotteryDrawId,
          );
          if (existing.auditHashVersion !== null) {
            const result = existing.resultSnapshot as Record<string, unknown>;
            this.assertSameLotterySnapshot(result.lottery, lottery);
          }
        }
      }
      calculatedNumber = Number(existing.normalizedWinningNumber);
    } else {
      const endOfDrawDay = campaign.drawDate
        ? new Date(campaign.drawDate.getTime() + 86_399_999)
        : new Date();
      const lottery = await this.prisma.lotteryDraw.findFirst({
        where: {
          ...(await trustedLotteryFilter(this.prisma)),
          drawDate: { lte: endOfDrawDay },
        },
        orderBy: { drawDate: 'desc' },
      });
      if (!lottery) {
        await this.recordWinnerLookup(
          campaignId,
          user,
          'AUTOMATIC',
          '',
          null,
          false,
        );
        throw new NotFoundException(
          'Ainda não existe resultado verificado para calcular esta campanha.',
        );
      }
      const rule = (campaign.publishedRuleSnapshot ??
        campaign.drawRuleTemplate?.ruleDefinition ??
        campaign.customDrawRule) as unknown as DrawRuleDefinition;
      if (!rule) {
        await this.recordWinnerLookup(
          campaignId,
          user,
          'AUTOMATIC',
          '',
          null,
          false,
          lottery.id,
        );
        throw new BadRequestException('Campanha sem regra publicada.');
      }
      const result = this.engine.evaluate(rule, {
        prizes: this.prizes(lottery),
        totalNumbers: campaign.totalNumbers,
      });
      calculatedNumber = Number(result.normalizedResult);
      lotteryDrawId = lottery.id;
    }
    const ticket = await this.resolveTicket(
      campaignId,
      calculatedNumber,
      campaign.unsoldNumberPolicy,
    );
    await this.recordWinnerLookup(
      campaignId,
      user,
      'AUTOMATIC',
      String(calculatedNumber),
      ticket?.number ?? calculatedNumber,
      Boolean(ticket),
      lotteryDrawId,
    );
    if (!ticket)
      throw new NotFoundException(
        'Nenhum participante encontrado para o número calculado.',
      );
    const completeTicket = await this.winnerTicket(campaignId, ticket.number);
    if (!completeTicket)
      throw new NotFoundException(
        'Nenhum participante encontrado para o número calculado.',
      );
    return this.winnerLookupPayload(
      campaign,
      completeTicket,
      'AUTOMATIC',
      calculatedNumber,
      lotteryDrawId,
    );
  }

  async winnerLookupHistory(campaignId: string, user: AuthenticatedUser) {
    await this.authorizedCampaign(campaignId, user);
    return this.prisma.auditLog.findMany({
      where: {
        entityType: 'Campaign',
        entityId: campaignId,
        action: { in: ['WINNER_LOOKUP_AUTOMATIC', 'WINNER_LOOKUP_MANUAL'] },
      },
      include: { actor: { select: { id: true, name: true, role: true } } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }
  listCampaignDraws() {
    return this.prisma.campaignDraw.findMany({
      include: { campaign: true, lotteryDraw: true, winners: true },
      orderBy: { executedAt: 'desc' },
    });
  }
  async invalidateDraw(id: string, user: AuthenticatedUser, reason: string) {
    const justification = reason?.trim();
    if (!justification)
      throw new BadRequestException('Justificativa obrigatória.');
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.campaignDraw.findUnique({ where: { id } });
      if (!current) throw new NotFoundException('Apuração não encontrada.');
      if (current.status === CampaignDrawStatus.INVALIDATED) return current;
      const changed = await tx.campaignDraw.updateMany({
        where: { id, status: current.status },
        data: { status: CampaignDrawStatus.INVALIDATED, notes: justification },
      });
      if (changed.count !== 1)
        throw new ConflictException(
          'A apuração mudou durante a invalidação. Atualize antes de tentar novamente.',
        );
      const next = await tx.campaignDraw.findUniqueOrThrow({ where: { id } });
      await this.audit(
        'CampaignDraw',
        id,
        'INVALIDATED',
        user,
        current,
        next,
        tx,
      );
      return next;
    });
  }

  listOrganizerWinners(user: AuthenticatedUser) {
    return this.prisma.winner.findMany({
      where: { campaign: { organizerId: user.id } },
      include: {
        campaign: true,
        buyer: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            city: true,
          },
        },
        ticket: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }
  listMyWinners(user: AuthenticatedUser) {
    return this.prisma.winner.findMany({
      where: { buyerId: user.id },
      include: { campaign: true, ticket: true },
      orderBy: { createdAt: 'desc' },
    });
  }
  async listBuyerDrawResults(user: AuthenticatedUser) {
    if (user.role !== UserRole.BUYER) throw new ForbiddenException();
    // Use existing isolated QA flags: no new production feature toggle or
    // write path. The exact marked fixture is never a confirmed result.
    const syntheticEnabled =
      process.env.APP_ENV === 'staging' &&
      process.env.PAYMENT_ENV === 'sandbox' &&
      process.env.INTEGRATIONS_MODE === 'sandbox' &&
      process.env.FEATURE_REAL_PAYMENTS === 'false' &&
      process.env.FEATURE_REAL_DRAWS === 'false';
    const paidTicket: Prisma.TicketWhereInput = {
      buyerId: user.id,
      status: TicketStatus.SOLD,
    };
    const paidPurchase: Prisma.PurchaseWhereInput = {
      buyerId: user.id,
      status: PurchaseStatus.PAID,
      tickets: { some: paidTicket },
    };
    const campaigns = await this.prisma.campaign.findMany({
      where: {
        purchases: { some: paidPurchase },
        OR: [
          {
            status: {
              in: [
                CampaignStatus.PUBLISHED,
                CampaignStatus.SOLD_OUT,
                CampaignStatus.DRAWN,
                CampaignStatus.FINISHED,
              ],
            },
            draws: { some: { status: CampaignDrawStatus.CONFIRMED } },
          },
          ...(syntheticEnabled
            ? [
                {
                  id: 'sortex-review-v1-c3',
                  status: CampaignStatus.CANCELLED,
                  title: { startsWith: '[FICTÍCIO] ' },
                  publishedAt: null,
                  purchasesBlocked: true,
                  draws: {
                    some: {
                      status: CampaignDrawStatus.SIMULATED,
                      lotteryDrawId: null,
                      confirmedAt: null,
                      confirmedByUserId: null,
                      ruleSnapshot: { path: ['syntheticReview'], equals: true },
                      resultSnapshot: {
                        path: ['syntheticReview'],
                        equals: true,
                      },
                    },
                  },
                },
              ]
            : []),
        ],
      },
      select: {
        id: true,
        title: true,
        status: true,
        purchases: {
          where: paidPurchase,
          select: {
            tickets: {
              where: paidTicket,
              distinct: ['campaignId'],
              select: { campaignId: true },
            },
          },
        },
        draws: { select: { status: true, winningNumber: true } },
        winners: {
          where: { buyerId: user.id, publicDisclosureAuthorized: true },
          select: { id: true, prizeName: true, publicDisplayName: true },
        },
      },
      orderBy: [{ drawDate: 'desc' }, { id: 'asc' }],
    });
    return campaigns.flatMap((campaign) => {
      if (
        !campaign.purchases.some(({ tickets }) =>
          tickets.some(({ campaignId }) => campaignId === campaign.id),
        )
      )
        return [];
      const isSynthetic = campaign.status === CampaignStatus.CANCELLED;
      const draw = campaign.draws.find(
        (item) =>
          item.status ===
            (isSynthetic
              ? CampaignDrawStatus.SIMULATED
              : CampaignDrawStatus.CONFIRMED) &&
          /^\d{1,12}$/.test(item.winningNumber) &&
          !/[^0-9]/.test(item.winningNumber),
      );
      return draw
        ? [
            {
              id: campaign.id,
              title: campaign.title,
              ...(isSynthetic ? { synthetic: true } : {}),
              draws: [{ winningNumber: draw.winningNumber }],
              winners: isSynthetic ? [] : campaign.winners,
            },
          ]
        : [];
    });
  }
  async updateWinner(
    id: string,
    user: AuthenticatedUser,
    dto: UpdateWinnerDto,
  ) {
    const current = await this.prisma.winner.findUnique({
      where: { id },
      include: { campaign: true },
    });
    if (!current) throw new NotFoundException();
    this.assertOwner(current.campaign.organizerId, user);
    return this.prisma.$transaction(async (tx) => {
      assertCampaignOperable(
        await lockCampaignOperation(tx, current.campaignId),
      );
      return tx.winner.update({
        where: { id },
        data: {
          status: dto.status,
          claimedAt:
            dto.status === WinnerStatus.CLAIMED ? new Date() : undefined,
          deliveredAt:
            dto.status === WinnerStatus.DELIVERED ? new Date() : undefined,
        },
      });
    });
  }
  async confirmReceipt(
    id: string,
    user: AuthenticatedUser,
    dto: ConfirmReceiptDto,
  ) {
    const winner = await this.prisma.winner.findUnique({ where: { id } });
    if (!winner || winner.buyerId !== user.id) throw new NotFoundException();
    if (!winner.deliveredAt)
      throw new BadRequestException(
        'O prêmio ainda não foi marcado como entregue.',
      );
    return this.prisma.$transaction(async (tx) => {
      assertCampaignOperable(
        await lockCampaignOperation(tx, winner.campaignId),
      );
      return tx.winner.update({
        where: { id },
        data: {
          ...dto,
          status: WinnerStatus.CONFIRMED_BY_WINNER,
          winnerConfirmedReceipt: true,
          winnerConfirmedReceiptAt: new Date(),
        },
      });
    });
  }
  async publicVerification(code: string) {
    const winner = await this.prisma.winner.findFirst({
      where: {
        publicVerificationCode: code,
        campaign: { publicationBlocked: false },
      },
      include: {
        campaign: {
          include: {
            organizer: {
              select: {
                name: true,
                organizerProfile: {
                  select: { organizationName: true, logoStorageKey: true },
                },
              },
            },
          },
        },
        campaignDraw: {
          include: {
            lotteryDraw: {
              select: {
                provider: true,
                lotteryName: true,
                extractionNumber: true,
                drawDate: true,
                drawTime: true,
                firstPrize: true,
                secondPrize: true,
                thirdPrize: true,
                fourthPrize: true,
                fifthPrize: true,
                sourceType: true,
                sourcePrizes: true,
                sourceDocumentHash: true,
                sourceUrl: true,
                status: true,
              },
            },
          },
        },
      },
    });
    if (
      winner?.campaign.publicationBlocked ||
      winner?.campaignDraw.status !== CampaignDrawStatus.CONFIRMED
    )
      throw new NotFoundException(
        'Não há prova de ganhador válida para este código.',
      );
    const { lotteryDraw, resultSnapshot } = winner.campaignDraw;
    const sourceUrl = (extraction: unknown, source: unknown) =>
      typeof extraction === 'string' &&
      FEDERAL_EXTRACTION_PATTERN.test(extraction) &&
      source === `${CAIXA_FEDERAL_ENDPOINT}/${extraction}`
        ? source
        : null;
    const record = (value: Prisma.JsonValue | undefined) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : null;
    const result = record(resultSnapshot);
    const snapshot = record(result?.lottery);
    return {
      verificationCode: winner.publicVerificationCode,
      status: winner.status,
      prizeName: winner.prizeName,
      winningNumber: winner.winningNumber,
      publicDisplayName: winner.publicDisplayName,
      publicCity: winner.publicCity,
      deliveryConfirmed: winner.winnerConfirmedReceipt,
      testimonial: winner.publicDisclosureAuthorized
        ? winner.testimonialText
        : null,
      videoUrl: winner.publicDisclosureAuthorized
        ? winner.testimonialVideoUrl
        : null,
      campaign: { title: winner.campaign.title, slug: winner.campaign.slug },
      organizer: {
        name:
          winner.campaign.organizer.organizerProfile?.organizationName ??
          winner.campaign.organizer.name,
        logo: winner.campaign.organizer.organizerProfile?.logoStorageKey,
      },
      draw: {
        date: winner.campaignDraw.confirmedAt,
        auditHash: winner.campaignDraw.auditHash,
        rule: winner.campaignDraw.ruleSnapshot,
        result: result
          ? {
              steps: result.steps,
              rawResult: result.rawResult,
              normalizedResult: result.normalizedResult,
              explanation: result.explanation,
              warnings: result.warnings,
              valid: result.valid,
              policy: result.policy,
              lottery: snapshot
                ? {
                    extractionNumber: snapshot.extractionNumber,
                    drawDate: snapshot.drawDate,
                    prizes: snapshot.prizes,
                    sourcePrizes: snapshot.sourcePrizes,
                    sourceDocumentHash: snapshot.sourceDocumentHash,
                    sourceUrl: sourceUrl(
                      snapshot.extractionNumber,
                      snapshot.sourceUrl,
                    ),
                  }
                : null,
            }
          : null,
        lottery: lotteryDraw
          ? {
              ...lotteryDraw,
              sourceUrl: sourceUrl(
                lotteryDraw.extractionNumber,
                lotteryDraw.sourceUrl,
              ),
            }
          : null,
      },
    };
  }

  private assertSameLotterySnapshot(
    saved: unknown,
    lottery: Awaited<ReturnType<typeof trustedLottery>>,
  ) {
    const proof = (saved ?? {}) as Record<string, unknown>;
    if (
      proof.extractionNumber !== lottery.extractionNumber ||
      proof.drawDate !== lottery.drawDate.toISOString() ||
      JSON.stringify(proof.prizes) !== JSON.stringify(this.prizes(lottery))
    )
      throw new ConflictException(
        'A extração mudou após a prévia da apuração. Revise o resultado.',
      );
  }

  private async loadExecution(
    id: string,
    user: AuthenticatedUser,
    lotteryId: string,
    strict: boolean,
  ) {
    const campaign = await this.prisma.campaign.findUnique({
      where: { id },
      include: { drawRuleTemplate: true },
    });
    if (!campaign) throw new NotFoundException('Campanha não encontrada.');
    this.assertOwner(campaign.organizerId, user);
    assertCampaignOperable(campaign);
    if (campaign.status !== CampaignStatus.PUBLISHED)
      throw new BadRequestException('A campanha precisa estar publicada.');
    const scheduledDrawAt = campaignDrawInstant(campaign);
    const now = new Date();
    if (strict && (!scheduledDrawAt || scheduledDrawAt > now))
      throw new BadRequestException('A data do sorteio ainda não chegou.');
    if (strict && campaign.salesEndAt && campaign.salesEndAt > now)
      throw new BadRequestException('As vendas ainda não foram encerradas.');
    const lottery = await trustedLottery(this.prisma, lotteryId);
    const rule = (campaign.publishedRuleSnapshot ??
      campaign.drawRuleTemplate?.ruleDefinition ??
      campaign.customDrawRule) as unknown as DrawRuleDefinition;
    if (!rule) throw new BadRequestException('Campanha sem regra publicada.');
    return { campaign, lottery, rule };
  }
  private async authorizedCampaign(id: string, user: AuthenticatedUser) {
    const campaign = await this.prisma.campaign.findUnique({
      where: { id },
      include: { drawRuleTemplate: true },
    });
    if (!campaign) throw new NotFoundException('Campanha não encontrada.');
    this.assertOwner(campaign.organizerId, user);
    return campaign;
  }
  private normalizeLookupNumber(raw: string, totalNumbers: number) {
    const value = raw.trim();
    if (!/^\d+$/.test(value))
      throw new BadRequestException('Informe um número válido.');
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 0 || number >= totalNumbers)
      throw new BadRequestException(
        `Informe um número entre 0 e ${Math.max(0, totalNumbers - 1)}.`,
      );
    return number;
  }
  private winnerTicket(campaignId: string, number: number) {
    return this.prisma.ticket.findFirst({
      where: { campaignId, number, status: TicketStatus.SOLD },
      include: {
        buyer: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            city: true,
            state: true,
          },
        },
        purchase: {
          include: {
            payments: {
              select: {
                id: true,
                status: true,
                method: true,
                approvedAt: true,
              },
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
        },
      },
    });
  }
  private winnerLookupPayload(
    campaign: {
      id: string;
      title: string;
      totalNumbers: number;
      mainPrizeName: string | null;
      estimatedPrizeValue: Prisma.Decimal | null;
    },
    ticket: Awaited<ReturnType<DrawsService['winnerTicket']>> & {},
    mode: 'AUTOMATIC' | 'MANUAL',
    calculatedNumber: number,
    lotteryDrawId?: string | null,
  ) {
    const payment = ticket.purchase.payments[0] ?? null;
    return {
      mode,
      campaign: { id: campaign.id, title: campaign.title },
      calculatedNumber: String(calculatedNumber).padStart(
        String(Math.max(0, campaign.totalNumbers - 1)).length,
        '0',
      ),
      winningNumber: String(ticket.number).padStart(
        String(Math.max(0, campaign.totalNumbers - 1)).length,
        '0',
      ),
      lotteryDrawId: lotteryDrawId ?? null,
      prize: {
        name: campaign.mainPrizeName ?? 'Prêmio principal',
        value: campaign.estimatedPrizeValue
          ? Number(campaign.estimatedPrizeValue)
          : null,
      },
      buyer: {
        ...ticket.buyer,
        profileImageUrl: null,
      },
      purchase: {
        id: ticket.purchase.id,
        createdAt: ticket.purchase.createdAt,
        status: ticket.purchase.status,
        total: Number(ticket.purchase.total),
        payment,
      },
      consultedAt: new Date(),
    };
  }
  private recordWinnerLookup(
    campaignId: string,
    user: AuthenticatedUser,
    mode: 'AUTOMATIC' | 'MANUAL',
    informedNumber: string,
    resolvedNumber: number | null,
    found: boolean,
    lotteryDrawId?: string | null,
  ) {
    return this.prisma.auditLog.create({
      data: {
        entityType: 'Campaign',
        entityId: campaignId,
        action: `WINNER_LOOKUP_${mode}`,
        actorUserId: user.id,
        actorRole: user.role,
        newData: {
          mode,
          informedNumber,
          resolvedNumber,
          found,
          lotteryDrawId: lotteryDrawId ?? null,
        },
      },
    });
  }
  private async resolveTicket(
    campaignId: string,
    number: number,
    policy: string,
  ) {
    const exact = await this.prisma.ticket.findFirst({
      where: { campaignId, number, status: TicketStatus.SOLD },
    });
    if (exact) return exact;
    if (policy === 'NEXT_SOLD_NUMBER')
      return this.prisma.ticket.findFirst({
        where: {
          campaignId,
          status: TicketStatus.SOLD,
          number: { gt: number },
        },
        orderBy: { number: 'asc' },
      });
    if (policy === 'PREVIOUS_SOLD_NUMBER')
      return this.prisma.ticket.findFirst({
        where: {
          campaignId,
          status: TicketStatus.SOLD,
          number: { lt: number },
        },
        orderBy: { number: 'desc' },
      });
    if (policy === 'CLOSEST_SOLD_NUMBER') {
      const [next, previous] = await Promise.all([
        this.prisma.ticket.findFirst({
          where: {
            campaignId,
            status: TicketStatus.SOLD,
            number: { gt: number },
          },
          orderBy: { number: 'asc' },
        }),
        this.prisma.ticket.findFirst({
          where: {
            campaignId,
            status: TicketStatus.SOLD,
            number: { lt: number },
          },
          orderBy: { number: 'desc' },
        }),
      ]);
      return !previous
        ? next
        : !next
          ? previous
          : next.number - number < number - previous.number
            ? next
            : previous;
    }
    return null;
  }
  private prizes(draw: {
    firstPrize: string;
    secondPrize: string;
    thirdPrize: string;
    fourthPrize: string;
    fifthPrize: string;
  }) {
    return [
      draw.firstPrize,
      draw.secondPrize,
      draw.thirdPrize,
      draw.fourthPrize,
      draw.fifthPrize,
    ] as [string, string, string, string, string];
  }
  private assertFivePrizes(
    dto: Pick<
      CreateLotteryDrawDto,
      'firstPrize' | 'secondPrize' | 'thirdPrize' | 'fourthPrize' | 'fifthPrize'
    >,
  ) {
    [
      dto.firstPrize,
      dto.secondPrize,
      dto.thirdPrize,
      dto.fourthPrize,
      dto.fifthPrize,
    ].forEach((v) => {
      if (typeof v !== 'string' || v.length !== 5 || !/^\d{5}$/.test(v))
        throw new BadRequestException(
          'Cada prêmio deve conter exatamente cinco dígitos.',
        );
    });
  }
  private assertOwner(owner: string, user: AuthenticatedUser) {
    if (user.role !== UserRole.ADMIN && owner !== user.id)
      throw new ForbiddenException('Você não pode operar esta campanha.');
  }
  private maskName(name: string) {
    const parts = name.trim().split(/\s+/);
    return parts.length > 1 ? `${parts[0]} ${parts.at(-1)?.[0]}.` : parts[0];
  }
  private audit(
    entityType: string,
    entityId: string,
    action: string,
    user: AuthenticatedUser,
    previousData?: unknown,
    newData?: unknown,
    client: Pick<Prisma.TransactionClient, 'auditLog'> = this.prisma,
  ) {
    return client.auditLog.create({
      data: {
        entityType,
        entityId,
        action,
        actorUserId: user.id,
        actorRole: user.role,
        previousData: previousData as Prisma.InputJsonValue,
        newData: newData as Prisma.InputJsonValue,
      },
    });
  }
}

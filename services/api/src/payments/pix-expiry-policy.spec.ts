import {
  absoluteProviderDate,
  decideApproval,
  pixApprovalTiming,
} from './pix-expiry-policy';
import { isSerializationConflict } from '../common/serialization-conflict';

const deadline = new Date('2026-11-29T15:30:00.000Z');
const date = (offsetSeconds: number) =>
  new Date(deadline.getTime() + 1000 * offsetSeconds);
const caps = { skewMs: 5000, reviewWindowMs: 120000 };
const verify = (seconds: number) => ({ deadline, verifiedAt: date(seconds) });

describe('evidência de aprovação Pix', () => {
  it('usa a aprovação explícita no prazo mesmo com aviso bem depois', () =>
    expect(decideApproval({ ...verify(200), approvedAt: date(-1) }, caps)).toBe(
      'ON_TIME',
    ));
  it('usa o horário de aprovação depois do prazo, não o de entrega', () =>
    expect(decideApproval({ ...verify(200), approvedAt: date(1) }, caps)).toBe(
      'LATE',
    ));
  it('aceita aprovação explícita exatamente no prazo', () =>
    expect(decideApproval({ ...verify(200), approvedAt: deadline }, caps)).toBe(
      'ON_TIME',
    ));
  it('uma consulta autenticada anterior comprova aprovação sem timestamp', () =>
    expect(
      decideApproval({ ...verify(130), firstConfirmedAt: date(-20) }, caps),
    ).toBe('ON_TIME'));
  it('envia somente a dúvida na borda à revisão imediata', () =>
    expect(decideApproval(verify(-3), caps)).toBe('DEADLINE_AMBIGUOUS'));
  it('não usa uma observação tardia como prova de atraso', () =>
    expect(decideApproval(verify(121), caps)).toBe('EVIDENCE_PENDING'));
  it('não trata timestamp futuro ou inválido como ausência normal', () => {
    expect(decideApproval({ ...verify(-80), approvedAt: date(20) }, caps)).toBe(
      'DEADLINE_AMBIGUOUS',
    );
    expect(
      decideApproval({ ...verify(-200), invalidTimestamp: true }, caps),
    ).toBe('EVIDENCE_PENDING');
  });
  it('exige offset ou Z, sem interpretar datas na zona do processo', () => {
    expect(absoluteProviderDate('2026-11-29T12:30:00')).toBeUndefined();
    expect(absoluteProviderDate('2026-11-29T12:30:00-03:00')).toEqual(deadline);
  });
  it('valida ajustes de homologação e desconsidera sobrescritas em produção', () => {
    const env = {
      SORTEX_PIX_APPROVAL_CLOCK_SKEW_SECONDS: '8',
      SORTEX_PIX_APPROVAL_REVIEW_WINDOW_SECONDS: '180',
    };
    expect(pixApprovalTiming({ ...env, APP_ENV: 'staging' })).toEqual({
      skewMs: 8000,
      reviewWindowMs: 180000,
    });
    expect(pixApprovalTiming({ ...env, APP_ENV: 'production' })).toEqual(caps);
    expect(
      pixApprovalTiming({
        APP_ENV: 'staging',
        SORTEX_PIX_APPROVAL_CLOCK_SKEW_SECONDS: '-1',
      }),
    ).toEqual(caps);
  });
  it('reconhece conflito serializável do banco, inclusive Prisma raw query', () => {
    expect(
      isSerializationConflict({ code: 'P2010', meta: { code: '40001' } }),
    ).toBe(true);
    expect(isSerializationConflict({ code: 'P2034' })).toBe(true);
    expect(
      isSerializationConflict({ code: 'P2010', meta: { code: '23505' } }),
    ).toBe(false);
  });
});

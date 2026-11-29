import {
  authorizationForPublication,
  campaignModalityCatalog,
  campaignModalityRequirement,
} from './campaign-modality';

describe('Configured campaign modalities and authorization', () => {
  const raw = JSON.stringify([
    { key: 'first', label: 'Sintética A', authorizationRequired: true },
    { key: 'second', label: 'Sintética B', authorizationRequired: false },
  ]);

  it('validates explicit true and false, rejecting malformed or duplicate configurations', () => {
    const catalog = campaignModalityCatalog(raw);
    expect(campaignModalityRequirement('first', catalog)).toBe(true);
    expect(campaignModalityRequirement('second', catalog)).toBe(false);
    expect(campaignModalityCatalog('[]')).toEqual([]);
    expect(() => campaignModalityRequirement('missing', catalog)).toThrow(
      'Selecione uma modalidade disponível.',
    );
    expect(() => campaignModalityCatalog('')).toThrow(
      'A configuração de modalidades está indisponível.',
    );
    expect(() =>
      campaignModalityCatalog(
        '[{"key":"first","label":"Sintética","authorizationRequired":"false"}]',
      ),
    ).toThrow();
    expect(() =>
      campaignModalityCatalog(JSON.stringify([...catalog, catalog[0]])),
    ).toThrow();
  });

  it('preserves original historical requirements and treats unverifiable references as plain optional text', () => {
    const publishedAt = new Date();
    expect(authorizationForPublication({ publishedAt })).toBe(false);
    expect(
      authorizationForPublication({
        publishedAt,
        authorizationRequired: true,
        authorizationNumber: 'NUM/123',
      }),
    ).toBe(true);
    expect(() =>
      authorizationForPublication({
        publishedAt,
        authorizationRequired: true,
        authorizationNumber: '    ',
      }),
    ).toThrow('Informe o número de autorização para publicar');
  });
});

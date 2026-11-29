# Pagamentos em análise por bloqueio

O bloqueio é informativo para a operação financeira: a SorteX suspende a
emissão dos títulos e o registro da venda. O participante paga diretamente
ao organizador no gateway. Esta tela e seus endpoints não cancelam cobranças,
não estornam, não têm saldo e não repassam valores.

## Dados e permissões

- Admin → Pagamentos → Pagamentos em análise por bloqueio. O grupo **já
  confirmado antes do bloqueio** é separado; o pagamento, título e taxas não
  são alterados pela revisão.
- Leitura e histórico requerem `FINANCE_READ`; CSV e atualização informativa
  requerem também `FINANCE_WRITE`. O painel do organizador é de consulta,
  disponível apenas para a própria campanha enquanto bloqueada; sem notas
  internas nem dados de contato ou credenciais de comprador.
- A revisão registra um novo evento de auditoria por alteração. A revisão
  otimista impede sobrescrever outra atualização. Não incluir dados pessoais,
  QR, chaves, códigos Pix ou credenciais nas observações.
- Totais por moeda e classificação são calculados para todos os resultados
  dos filtros (não só para a página). Datas de filtro são dias de Brasília, e
  o fim é inclusivo. Registros sem data comprovada só aparecem sem filtro de
  data. O CSV não inclui observações e neutraliza fórmulas de planilha.
- Configure `SORTEX_BLOCKED_PAYMENT_REVIEW_ALERT_DAYS` para alertar sobre
  casos ainda não concluídos, desde que a data tenha sido comprovada. Não há
  padrão. O alerta sinaliza dias inteiros decorridos, não tem efeito financeiro.

## Migração e paridade

A migração projeta a união deduplicada entre a marca
`Payment.metadata.campaignBlockManualReview=true` e os eventos de auditoria
`CAMPAIGN_BLOCK_PAYMENT_REVIEW` / `CAMPAIGN_BLOCK_PROVIDER_APPROVAL_REVIEW`
associados àquele pagamento. Um log tardio do provedor ou uma marca sem
auditoria não prova a data do bloqueio; só o evento direto informa essa data.
A classificação toma a primeira evidência de auditoria disponível, incluindo
a fase original de pagamentos já confirmados. A projeção de novas evidências
é feita no mesmo banco e transação. Não se reclassifica a situação de análise
ao repetir a ação de bloqueio ou receber outro aviso do provedor.

Após a migração, em uma base explicitamente autorizada, execute com sessão
somente leitura `services/api/scripts/check-blocked-payment-review-parity.sql`.
Conferir `reconciled = true` e zero diferenças de IDs, fase e data. A contagem
bruta de registros com a marca textual pode ser menor do que o total porque
também há evidências só em auditoria. Não infira pendência financeira a partir
dessa diferença.

As rotas são `GET /admin/blocked-payment-reviews`, `.../export.csv`,
`GET .../:paymentId/history`, `PATCH .../:paymentId`, e a consulta sem
mutações `GET /payments/organizer/campaigns/:id/blocked-payment-reviews`.

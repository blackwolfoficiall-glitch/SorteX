# Fila e batimento de reconsulta de reservas

A fila guarda tentativas de conferência e não substitui as transições do
pagamento. Ela não devolve dinheiro, não paga, não libera cota por conta própria
e nunca contata uma conta de produção. Apenas a evidência autenticada que já
passa pelo serviço de pagamentos autoriza confirmação ou encerramento existente.

A API pode receber um tick externo via `POST /ops/payment-expiry-reconciliation/run`.
Não há timer de processo ou job instalado. O endpoint fica desligado por padrão
e exige homologação isolada (`APP_ENV=staging`, `PAYMENT_ENV=sandbox` e
`FEATURE_REAL_PAYMENTS=false`), opt-in `SORTEX_PAYMENT_EXPIRY_WORKER_ENABLED=true`,
segredo exclusivo de pelo menos 32 bytes no header `x-sortex-worker-token` e
um timestamp inicial explícito UTC terminado em Z em
`SORTEX_PAYMENT_EXPIRY_MONITORING_START_AT`. Não coloque o segredo na URL, no
bundle, no frontend ou em logs. A conferência com o provedor exige também as
credenciais de teste verificadas pelo serviço de pagamentos.

Somente após autorização de ativação em homologação, configure cadência de um
minuto e use um timestamp UTC atual no início de um novo período de observação
(não reescreva em deploys rotineiros). Sugestões configuráveis: limiar de silêncio
180 segundos, três tentativas automáticas espaçadas, reconsulta manual em
15 minutos. Há lease persistente para evitar rodadas simultâneas. Uma execução
vazia ainda atualiza o batimento; falhas individuais vão para a fila sem fingir
que o agendador parou. O cron recebe apenas a contagem de conferências. Não há
gatilho de agendamento neste repositório.

O painel **Admin → Pagamentos → Cotas em análise manual** lê o batimento e itens
por GET aprovado para `FINANCE_READ`, sem dados de conta, QR, código Pix ou
identificadores do gateway. Ícones/textos distinguem serviço desativado, aguardando
primeira rodada, configuração inválida, operando, rodadas falhando e parado.
A própria consulta administrativa não toca o provedor nem aciona o agendador.
Filas manuais ficam bloqueadas até evidência conclusiva; cobranças aprovadas
sem título não são tratadas como venda concluída.

Se o agendador parar, investigue o acionador e a última resposta do endpoint,
sem soltar a reserva ou reenviar pagamento. Desative apenas o flag do worker
para suspender novos ticks; a fila e seu histórico permanecem.

O alerta de idade de casos manuais é separado do batimento. Ao configurar
`SORTEX_PAYMENT_EXPIRY_MANUAL_ALERT_MINUTES`, o painel destaca a quantidade de
casos abertos há pelo menos esse tempo. Sem valor válido, este alerta de idade
fica desligado. Ele não altera pagamentos nem expira reservas.

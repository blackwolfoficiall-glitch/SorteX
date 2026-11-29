# Conferência da configuração efetiva da API QA

`GET /health` não expõe credenciais e não usa cache. Os campos legados
`status`, `version`, `environment` e `timestamp` foram mantidos.
Em homologação, confira no mesmo request:

- `revision`: SHA Git completo usado para gerar a API, igual a `version`;
  identificadores que não sejam SHA inteiro autorizado pelo formato retornam
  `null` para `revision`.
- `timeZone`: fuso efetivo visto pelo Node/Intl, não o texto de `TZ`.
  Para a QA isolada deve ser `UTC`.
- `paymentEnvironment`: enum de configuração (`sandbox`, `test`,
  `production`) ou `null` para ausente/inválido. Para a QA, `sandbox`.
- `featureRealPayments`: booleano estrito ou `null` para ausente/inválido.
  Para a QA, `false`. `null` não comprova uma trava.

`GET /health/ready` continua confirmando prontidão de banco e armazenamento.
`environment: "production"` no processo Node não identifica por si só o
ambiente de negócio: a QA também usa esse modo de execução.

Os scripts do projeto **isolado Web + iOS** anotam `TZ=UTC` durante o bootstrap
e, na atualização, enviam somente `APP_VERSION` e `TZ` além do código. Mantêm
as outras configurações e conferem o SHA e as propriedades efetivas acima
antes de declarar a nova revisão pronta. Não é uma autorização para executar
esses scripts, migrar banco, nem alterar produção ou outros ambientes.

Esses campos só existem na nova revisão de diagnóstico. Não use o SHA da
base como se identificasse um pacote compilado com este código.

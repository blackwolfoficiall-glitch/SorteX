import React, { useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import {
  PremiumButton,
  PremiumMessage,
  PremiumPage,
  PremiumPanel,
  premiumTypography,
  usePremiumTheme,
} from "../theme/premium";
import {
  formatFinanceMoney,
  ledgerStatuses,
  isHistoricalCustodyEntry,
  ledgerTypes,
  loadOrganizerFinance,
  statementPageNavigation,
  type FinanceBalance,
  type FinanceClient,
  type FinanceRead,
  type FinanceSession,
  type LedgerItem,
  type Statement,
} from "./finance";

const when = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "short",
  timeStyle: "short",
});
type ScreenState = Exclude<FinanceRead, { kind: "stale" }> | { kind: "loading" | "error" };
type PageResult = {
  sessionKey: string;
  page: number;
  attempt: number;
  state: ScreenState;
};

export function NativeOrganizerFinance({
  client,
  session,
}: {
  client: FinanceClient;
  session: FinanceSession;
}) {
  const theme = usePremiumTheme();
  const { organizerId, revision } = session;
  const sessionKey = `${organizerId}:${revision}`;
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<PageResult>();
  const sameRead = result?.sessionKey === sessionKey && result.attempt === attempt;
  const state: ScreenState = sameRead && result.page === page ? result.state : { kind: "loading" };
  // While moving within the same statement, keep only the last verified
  // balance. Never keep previous entries or show cached amounts after an
  // error, refresh, new session, or incompatible API.
  const verifiedPrior =
    state.kind === "loading" && sameRead && result.page !== page && result.state.kind === "ok"
      ? result.state
      : null;
  const balance = state.kind === "ok" ? state.balance : verifiedPrior?.balance;
  useEffect(() => {
    let active = true;
    void loadOrganizerFinance(client, { organizerId, revision }, page)
      .then((next) => {
        if (active && next.kind !== "stale") setResult({ sessionKey, page, attempt, state: next });
      })
      .catch(() => {
        if (active) setResult({ sessionKey, page, attempt, state: { kind: "error" } });
      });
    return () => {
      active = false;
    };
  }, [attempt, client, organizerId, page, revision, sessionKey]);

  const reload = () => setAttempt((current) => current + 1);
  return (
    <PremiumPage title="Financeiro" top={false} bottom>
      <PremiumMessage message="Este demonstrativo mostra vendas e taxas registradas. Consulte recebimentos e valores disponíveis no seu gateway." />
      {verifiedPrior && (
        <PremiumMessage message="Vendas e taxas da última consulta enquanto a nova página do demonstrativo carrega." />
      )}
      {balance && <BalanceCards balance={balance} />}

      {state.kind === "loading" && (
        <PremiumPanel title={verifiedPrior ? "Extrato interno" : undefined}>
          <ActivityIndicator
            accessibilityLabel={
              verifiedPrior ? "Carregando página do extrato" : "Carregando financeiro"
            }
            color={theme.accent}
          />
          <Text
            accessibilityLiveRegion="polite"
            style={[premiumTypography.body, { color: theme.muted }]}
          >
            {verifiedPrior
              ? `Carregando a página ${page} do extrato…`
              : "Consultando vendas, taxas e registros…"}
          </Text>
        </PremiumPanel>
      )}

      {(state.kind === "unavailable" || state.kind === "error") && (
        <PremiumPanel
          title={state.kind === "unavailable" ? "Financeiro indisponível" : "Falha na consulta"}
        >
          <PremiumMessage
            error
            message={
              state.kind === "unavailable"
                ? "Os dados financeiros não estão disponíveis agora. Nenhum valor foi exibido."
                : "Não foi possível carregar os dados financeiros. Nenhum valor foi exibido. Confira sua conexão e tente novamente."
            }
          />
          <PremiumButton title="Tentar novamente" onPress={reload} />
          {page > 1 && (
            <PremiumButton title="Voltar à primeira página do extrato" onPress={() => setPage(1)} />
          )}
        </PremiumPanel>
      )}

      {state.kind === "ok" && (
        <>
          <StatementPage statement={state.statement} onPage={setPage} />
          <PremiumButton title="Atualizar financeiro" onPress={reload} />
        </>
      )}
    </PremiumPage>
  );
}

function BalanceCards({ balance }: { balance: FinanceBalance }) {
  if (!balance.accountExists) {
    return (
      <PremiumPanel title="Vendas e taxas">
        <PremiumMessage message="Ainda não há vendas ou taxas registradas." />
      </PremiumPanel>
    );
  }
  return (
    <PremiumPanel title="Vendas e taxas">
      <MoneyRow label="Vendas brutas registradas" value={balance.gross} />
      <MoneyRow label="Valor líquido estimado das vendas" value={balance.net} />
      <MoneyRow label="Taxas SorteX" value={balance.platformFees} />
      <MoneyRow label="Taxas de processamento registradas" value={balance.gatewayFees} />
      <PremiumMessage message="As taxas de processamento podem ser estimadas. Consulte recebimentos e valores disponíveis no seu gateway." />
    </PremiumPanel>
  );
}

function MoneyRow({ label, value }: { label: string; value: string }) {
  const theme = usePremiumTheme();
  return (
    <View style={styles.moneyRow}>
      <Text style={[premiumTypography.body, styles.moneyLabel, { color: theme.muted }]}>
        {label}
      </Text>
      <Text style={[premiumTypography.label, { color: theme.text }]}>
        {formatFinanceMoney(value)}
      </Text>
    </View>
  );
}

function StatementPage({
  statement,
  onPage,
}: {
  statement: Statement;
  onPage: (page: number) => void;
}) {
  const theme = usePremiumTheme();
  const { page, last, next, previous, pastEnd } = statementPageNavigation(
    statement.pagination,
  );
  const rows = statement.data.filter((entry) => !isHistoricalCustodyEntry(entry.type));
  return (
    <>
      <PremiumPanel title="Extrato interno">
        <PremiumMessage
          message={rows.length === 1 ? "1 registro exibido nesta página." : `${rows.length.toLocaleString("pt-BR")} registros exibidos nesta página.`}
        />
        {pastEnd ? (
          <>
            <PremiumMessage message="Esta página não existe mais. Consulte a última página disponível." />
            <PremiumButton title="Abrir última página do extrato" onPress={() => onPage(last)} />
          </>
        ) : (
          <>
            {rows.length > 0 && (
              <PremiumMessage message="As datas e horas seguem o horário deste aparelho." />
            )}
            {last > 1 && (
              <>
                <Text
                  accessibilityLiveRegion="polite"
                  style={[premiumTypography.label, { color: theme.text }]}
                >
                  Página {page} de {last}
                </Text>
                <View style={styles.pageButtons}>
                  <View style={styles.pageButton}>
                    <PremiumButton
                      title="Página anterior do extrato"
                      disabled={previous === null}
                      onPress={() => {
                        if (previous !== null) onPage(previous);
                      }}
                    />
                  </View>
                  <View style={styles.pageButton}>
                    <PremiumButton
                      title="Próxima página do extrato"
                      disabled={next === null}
                      onPress={() => {
                        if (next !== null) onPage(next);
                      }}
                    />
                  </View>
                </View>
              </>
            )}
            {!rows.length && (
              <PremiumMessage
                message={
                  page === 1
                    ? "Nenhum lançamento no extrato."
                    : "Esta página do extrato não tem lançamentos."
                }
              />
            )}
          </>
        )}
      </PremiumPanel>
      {!pastEnd && rows.map((entry) => <StatementItem key={entry.id} entry={entry} />)}
    </>
  );
}

function StatementItem({ entry }: { entry: LedgerItem }) {
  const theme = usePremiumTheme();
  const debit = entry.direction === "DEBIT";
  const name = debit ? "Dedução registrada" : "Valor registrado";
  const formatted = formatFinanceMoney(entry.amount, entry.direction);
  return (
    <PremiumPanel title={ledgerTypes[entry.type]}>
      <View style={styles.moneyRow}>
        <Text style={[premiumTypography.body, styles.moneyLabel, { color: theme.muted }]}>
          {name}
        </Text>
        <Text style={[premiumTypography.label, { color: debit ? theme.error : theme.success }]}>
          {formatted}
        </Text>
      </View>
      <PremiumMessage
        message={`${ledgerStatuses[entry.status]} · ${when.format(new Date(entry.createdAt))}`}
      />
      {!!entry.campaignTitle && <PremiumMessage message={`Campanha: ${entry.campaignTitle}`} />}
    </PremiumPanel>
  );
}

const styles = StyleSheet.create({
  moneyRow: {
    gap: 6,
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    flexWrap: "wrap",
  },
  moneyLabel: { flexBasis: 139, flexShrink: 1, flexGrow: 1 },
  pageButtons: { gap: 8, flexDirection: "row", flexWrap: "wrap" },
  pageButton: { flexGrow: 1, flexBasis: 125, minWidth: 0 },
});

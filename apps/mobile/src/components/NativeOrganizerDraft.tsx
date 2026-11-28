import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Keyboard, KeyboardAvoidingView, Platform, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useNavigation, usePreventRemove } from "@react-navigation/native";
import { ApiError } from "../api/client";
import { client } from "../auth/runtime";
import {
  draftFields,
  draftRegulationTemplate,
  draftReviewQuantities,
  draftSaveFeedback,
  emptyOrganizerDraft,
  formatDraftCharacterCount,
  confirmedCampaignEdit,
  listOrganizerPromotionModalities,
  type OrganizerPromotionModality,
  isEditableOrganizerCampaign,
  listOrganizerDrawTemplates,
  mayChooseOrganizerDrawTemplate,
  saveOrganizerCampaign,
  type OrganizerDraftFields,
  type OrganizerDraftRecord,
  type OrganizerDrawTemplate,
} from "../domain/organizer-draft";
import {
  changedDraftFields,
  checkedWizardFields,
  confirmedDraftWrite,
  draftWizardStages,
} from "../domain/organizer-draft-wizard";
import { NativeOrganizerDraftCover } from "./NativeOrganizerDraftCover";
import { activeCoverSession } from "../domain/organizer-draft-cover";
import {
  PremiumButton,
  PremiumChoice,
  PremiumField,
  PremiumMessage,
  PremiumPage,
  PremiumPanel,
  premiumTypography,
  usePremiumTheme,
} from "../theme/premium";

function dateMask(value: string) {
  const digits = value.replace(/\D/g, "").slice(0, 8);
  return [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4)].filter(Boolean).join("/");
}
function timeMask(value: string) {
  const digits = value.replace(/\D/g, "").slice(0, 4);
  return [digits.slice(0, 2), digits.slice(2)].filter(Boolean).join(":");
}

function CountedDraftField(props: React.ComponentProps<typeof PremiumField> & { value: string }) {
  const theme = usePremiumTheme();
  const count = formatDraftCharacterCount(props.value);
  return (
    <View style={{ gap: 4 }}>
      <PremiumField {...props} />
      <Text style={[premiumTypography.body, { color: theme.muted }]}>
        {`${count} ${count === "1" ? "caractere" : "caracteres"}`}
      </Text>
    </View>
  );
}

export function NativeOrganizerDraft({
  organizerId,
  revision,
  campaignId,
  onSaved,
  onPrizes,
  onPromotions,
}: {
  organizerId: string;
  revision: number;
  campaignId?: string;
  onSaved: () => void;
  onPrizes: (campaignId: string) => void;
  onPromotions: (campaignId: string) => void;
}) {
  const theme = usePremiumTheme();
  const navigation = useNavigation();
  const [step, setStep] = useState(0);
  const [reload, setReload] = useState(0);
  const [creationUncertain, setCreationUncertain] = useState(false);
  const [fields, setFields] = useState(emptyOrganizerDraft);
  const [draft, setDraft] = useState<OrganizerDraftRecord>();
  // A cover refresh may return newer content. Keep the form's comparison
  // baseline so a subsequent save does not resend fields the user never edited.
  const loadedDraft = useRef<OrganizerDraftRecord | undefined>(undefined);
  const [loading, setLoading] = useState(Boolean(campaignId));
  const [busy, setBusy] = useState(false);
  const [coverBusy, setCoverBusy] = useState(false);
  const sendingCover = useRef(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [modalities, setModalities] = useState<OrganizerPromotionModality[]>();
  const [modalitiesUnavailable, setModalitiesUnavailable] = useState(false);
  const discardAlert = useRef(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [rules, setRules] = useState<OrganizerDrawTemplate[]>();
  const [rulesBusy, setRulesBusy] = useState(false);
  const [rulesError, setRulesError] = useState("");
  const fetchingRules = useRef(false);
  const active = useRef(false);
  const saving = useRef(false);
  const sameAccount = () => activeCoverSession(client, organizerId, revision);
  const errorMessage = (e: unknown) =>
    e instanceof Error ? e.message : "Não foi possível salvar a campanha.";

  const dirty = changedDraftFields(fields, loadedDraft.current);
  usePreventRemove(dirty || busy || coverBusy, ({ data }) => {
    if (saving.current || sendingCover.current || discardAlert.current) return;
    discardAlert.current = true;
    Alert.alert("Sair sem salvar?", "Suas alterações serão perdidas.", [
      { text: "Continuar editando", style: "cancel", onPress: () => { discardAlert.current = false; } },
      { text: "Sair sem salvar", style: "destructive", onPress: () => {
        discardAlert.current = false;
        navigation.dispatch(data.action);
      } },
    ], { cancelable: true, onDismiss: () => { discardAlert.current = false; } });
  });

  useEffect(() => {
    let alive = true;
    void listOrganizerPromotionModalities(client).then((items) => {
      if (alive && sameAccount()) { setModalities(items); setModalitiesUnavailable(false); }
    }).catch(() => { if (alive && sameAccount()) setModalitiesUnavailable(true); });
    return () => { alive = false; };
  }, [organizerId, revision, reload]);

  useEffect(() => {
    active.current = true;
    let alive = true;
    if (campaignId) {
      setLoading(true);
      setError("");
      client
        .request<OrganizerDraftRecord>(`/campaigns/${encodeURIComponent(campaignId)}`)
        .then((item) => {
          if (!alive || !sameAccount()) return;
          if (item.id !== campaignId || item.organizerId !== organizerId)
            throw new Error("Não foi possível confirmar a campanha.");
          if (!isEditableOrganizerCampaign(item.status))
            throw new Error("Esta campanha não pode mais ser editada.");
          loadedDraft.current = item;
          setSaved(false);
          setDraft(item);
          setFields(draftFields(item));
        })
        .catch((e: unknown) => {
          if (alive && sameAccount()) setError(errorMessage(e));
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    }
    return () => {
      alive = false;
      active.current = false;
    };
  }, [campaignId, organizerId, revision, reload]);

  const update = (field: keyof OrganizerDraftFields) => (value: string) => {
    if (saving.current) return;
    setSaved(false);
    setFields((prev) => ({ ...prev, [field]: value }));
  };

  async function fetchRules() {
    if (fetchingRules.current || !sameAccount()) return;
    fetchingRules.current = true;
    setRulesBusy(true);
    setRulesError("");
    try {
      const models = await listOrganizerDrawTemplates(client);
      if (active.current && sameAccount()) setRules(models);
    } catch (e) {
      if (active.current && sameAccount())
        setRulesError(
          e instanceof Error ? e.message : "Não foi possível carregar os modelos de regra.",
        );
    } finally {
      fetchingRules.current = false;
      if (active.current && sameAccount()) setRulesBusy(false);
    }
  }
  if (loading)
    return (
      <PremiumPage title="Carregando campanha" top={false} bottom>
        <ActivityIndicator accessibilityLabel="Carregando" color={theme.accent} />
      </PremiumPage>
    );

  const editable = !campaignId || isEditableOrganizerCampaign(draft?.status);
  const copyOnly = draft && draft.status !== "DRAFT";
  const title =
    !campaignId && !draft ? "Nova campanha" : copyOnly ? "Editar campanha" : "Editar rascunho";
  const selectedRule = rules?.find((rule) => rule.id === fields.drawRuleTemplateId);
  const phase = draftWizardStages[step] ?? draftWizardStages[0];
  const wizard = !copyOnly && editable;
  const operationBusy = busy || coverBusy;
  const reviewQuantities = draftReviewQuantities(fields);
  const saveFeedback = draftSaveFeedback({
    creationUncertain,
    busy,
    saved,
    dirty,
    copyOnly: Boolean(copyOnly),
    existing: Boolean(draft),
  });
  function goStep(next: number) {
    if (saving.current || sendingCover.current) return;
    Keyboard.dismiss();
    if (next > step) {
      try {
        checkedWizardFields(phase.key, fields, loadedDraft.current);
      } catch (cause) {
        setError(errorMessage(cause));
        return;
      }
    }
    setError("");
    setStep(next);
  }

  function save() {
    if (!editable || saving.current || sendingCover.current || creationUncertain || !sameAccount()) return;
    Keyboard.dismiss();
    saving.current = true;
    setBusy(true);
    setError("");
    const baseline = loadedDraft.current;
    let responded = false;
    void (async () => {
      if (baseline && fields.drawRuleTemplateId !== (baseline.drawRuleTemplateId ?? "") &&
          !mayChooseOrganizerDrawTemplate(draft))
        throw new Error("A regra mudou. Abra o rascunho novamente para conferir.");
      const result = await saveOrganizerCampaign(client, fields, baseline);
      responded = true;
      if (!active.current || !sameAccount()) return;
      if (!confirmedDraftWrite(result, organizerId, baseline) ||
          (result !== baseline && !confirmedCampaignEdit(baseline, result)))
        throw new Error("Não foi possível confirmar o salvamento. Confira a campanha na lista.");
      // Refresh the differential-save baseline only after the owning API confirms.
      // The no-op path returns the original baseline; do not roll the cover back.
      if (result !== baseline) {
        loadedDraft.current = result;
        setDraft(result);
        setFields(draftFields(result));
      }
      setSaved(result !== baseline);
    })().catch((cause: unknown) => {
      if (!active.current || !sameAccount()) return;
      if (!baseline && (responded || (cause instanceof ApiError &&
          (cause.status === 0 || cause.status >= 500 || (cause.status >= 200 && cause.status < 300))))) {
        setCreationUncertain(true);
        setError("Não foi possível confirmar se o rascunho foi criado. Confira na lista de campanhas antes de iniciar outro. Os dados ainda estão neste formulário.");
      } else if (cause instanceof ApiError && cause.status === 412) {
        setError("A campanha foi alterada em outro lugar. Suas alterações continuam no formulário. Copie o que precisa preservar e reabra o rascunho para conferir a versão atual.");
      } else {
        setError(errorMessage(cause));
      }
    }).finally(() => {
      saving.current = false;
      if (active.current && sameAccount()) setBusy(false);
    });
  }

  function applyRegulationTemplate() {
    if (operationBusy || !sameAccount()) return;
    const apply = () => {
      if (!active.current || saving.current || !sameAccount()) return;
      update("regulation")(draftRegulationTemplate);
    };
    if (fields.regulation.trim()) {
      Alert.alert("Substituir o regulamento?", "O modelo vai substituir apenas o texto deste campo.", [
        { text: "Manter meu texto", style: "cancel" },
        { text: "Usar modelo", onPress: apply },
      ]);
    } else {
      apply();
    }
  }

  const selectedModality = modalities?.find(({ key }) => key === fields.promotionModality);
  const authorizationRequired = selectedModality?.authorizationRequired ??
    (fields.promotionModality === draft?.promotionModality && draft?.authorizationRequired === true);

  const formContent = (
    <PremiumPage key={wizard ? phase.key : title} title={title} top={false} bottom={!editable}>
      {editable && (
        <PremiumMessage
          message={
            copyOnly
              ? "Aqui você pode editar o título, o resumo público e a descrição. As demais opções permanecem no painel web."
              : "O rascunho é privado. Salve quando quiser e retome pela lista de campanhas."
          }
        />
      )}
      {!!error && <PremiumMessage error message={error} />}
      {!editable && !draft && campaignId && (
        <PremiumButton title="Tentar carregar novamente" onPress={() => setReload((n) => n + 1)} />
      )}
      {editable && (
        <>
          {wizard && (
            <View style={{ gap: 8 }}>
              <Text style={[premiumTypography.label, { color: theme.text }]}>
                {`Etapa ${step + 1} de ${draftWizardStages.length}: ${phase.title}`}
              </Text>
              <View
                accessibilityRole="progressbar"
                accessibilityLabel="Etapas do editor"
                accessibilityValue={{ min: 1, max: draftWizardStages.length, now: step + 1 }}
                style={{ height: 8, borderRadius: 4, backgroundColor: theme.tint, overflow: "hidden" }}
              >
                <View style={{ width: `${(step + 1) * 100 / draftWizardStages.length}%`, height: "100%", backgroundColor: theme.accent }} />
              </View>
            </View>
          )}
          {(copyOnly || phase.key === "info") && <PremiumPanel title="Informações da campanha">
            <PremiumField
              testID="sortex-organizer-draft-title"
              label="Título"
              placeholder="Ex.: Campanha de aniversário"
              value={fields.title}
              onChangeText={update("title")}
              editable={!busy}
              maxLength={120}
            />
            <CountedDraftField
              label="Resumo público"
              placeholder="Ex.: Participe da campanha de aniversário e conheça o prêmio."
              value={fields.shortDescription ?? ""}
              onChangeText={update("shortDescription")}
              editable={!busy}
              multiline
            />
            <CountedDraftField
              label="Descrição completa"
              placeholder="Ex.: Conte o objetivo da campanha e explique como participar."
              value={fields.description}
              onChangeText={update("description")}
              editable={!busy}
              multiline
            />
          </PremiumPanel>}
          {wizard && (
            <>
              {phase.key === "info" && <PremiumPanel title="Regras de participação">
                <CountedDraftField
                  label="Regulamento"
                  placeholder="Ex.: Descreva quem pode participar, as datas e como será a entrega do prêmio."
                  value={fields.regulation}
                  onChangeText={update("regulation")}
                  editable={!busy}
                  multiline
                />
                <PremiumMessage message="O modelo é um roteiro editável, não uma validação jurídica. Preencha as informações reais da campanha." />
                <PremiumButton title="Usar modelo" disabled={operationBusy} onPress={applyRegulationTemplate} />
                <PremiumButton
                  title="Gerar com IA"
                  disabled={operationBusy}
                  onPress={() => Alert.alert("Geração não disponível", "Por enquanto, use o modelo editável ou escreva seu regulamento.")}
                />
                {!!modalities?.length && (
                  <View style={{ gap: 6 }}>
                    <PremiumMessage message="Modalidade da promoção" />
                    {modalities.map(({ key, label }) => (
                      <PremiumButton key={key} title={label} filled={fields.promotionModality === key}
                        disabled={operationBusy} onPress={() => update("promotionModality")(key)} />
                    ))}
                  </View>
                )}
                {modalities !== undefined ? (
                  <>
                    <PremiumField
                      label={authorizationRequired ? "Número de autorização/certificado (obrigatório para publicar)" : "Número de autorização/certificado da promoção"}
                      placeholder="Ex.: 1234/2026"
                      value={fields.authorizationNumber ?? ""}
                      editable={!operationBusy}
                      maxLength={80}
                      onChangeText={update("authorizationNumber")}
                    />
                    <PremiumMessage message="Número informado pelo organizador. Será exibido ao publicar e não é verificado pela SorteX." />
                  </>
                ) : modalitiesUnavailable ? (
                  <PremiumMessage message="O campo de autorização não está disponível nesta versão do serviço." />
                ) : null}
              </PremiumPanel>}
              {phase.key === "prizes" && <PremiumPanel title="Prêmio principal">
                <PremiumField
                  label="Prêmio principal"
                  placeholder="Ex.: Bicicleta aro 29"
                  value={fields.mainPrizeName}
                  onChangeText={update("mainPrizeName")}
                  editable={!busy}
                />
                <CountedDraftField
                  placeholder="Ex.: Informe o modelo, as características e o que está incluído."
                  label="Descrição do prêmio"
                  value={fields.mainPrizeDescription}
                  onChangeText={update("mainPrizeDescription")}
                  editable={!busy}
                  multiline
                />
                <PremiumField
                  label="Valor estimado do prêmio (R$)"
                  value={fields.estimatedPrizeValue}
                  onChangeText={update("estimatedPrizeValue")}
                  editable={!busy}
                  keyboardType="decimal-pad"
                />
              </PremiumPanel>}
              {phase.key === "numbers" && <PremiumPanel title="Cotas">
                <PremiumField
                  label="Quantidade de cotas"
                  value={fields.totalNumbers}
                  onChangeText={update("totalNumbers")}
                  editable={!busy}
                  keyboardType="number-pad"
                />
                <PremiumField
                  label="Valor da cota (R$)"
                  value={fields.numberPrice}
                  onChangeText={update("numberPrice")}
                  editable={!busy}
                  keyboardType="decimal-pad"
                />
                <PremiumField
                  label="Compra mínima (cotas)"
                  value={fields.minimumPurchase}
                  onChangeText={update("minimumPurchase")}
                  editable={!busy}
                  keyboardType="number-pad"
                  placeholder="1"
                />
              </PremiumPanel>}
              {phase.key === "dates" && <PremiumPanel title="Calendário">
                <PremiumField
                  label="Data do sorteio (DD/MM/AAAA)"
                  value={fields.drawDate}
                  onChangeText={(value) => update("drawDate")(dateMask(value))}
                  editable={!busy}
                  keyboardType="number-pad"
                  maxLength={10}
                  placeholder="DD/MM/AAAA"
                />
                <PremiumField
                  label="Horário do sorteio (HH:MM, Brasília para novas datas)"
                  value={fields.drawTime}
                  onChangeText={(value) => update("drawTime")(timeMask(value))}
                  editable={!busy}
                  keyboardType="number-pad"
                  maxLength={5}
                  placeholder="HH:MM"
                />
                <PremiumField
                  label="Data de início das vendas (DD/MM/AAAA)"
                  value={fields.salesStartDate}
                  onChangeText={(value) => update("salesStartDate")(dateMask(value))}
                  editable={!busy}
                  keyboardType="number-pad"
                  maxLength={10}
                  placeholder="DD/MM/AAAA"
                />
                <PremiumField
                  label="Horário de início das vendas (HH:MM)"
                  value={fields.salesStartTime}
                  onChangeText={(value) => update("salesStartTime")(timeMask(value))}
                  editable={!busy}
                  keyboardType="number-pad"
                  maxLength={5}
                  placeholder="HH:MM"
                />
                <PremiumField
                  label="Data de encerramento das vendas (DD/MM/AAAA)"
                  value={fields.salesEndDate}
                  onChangeText={(value) => update("salesEndDate")(dateMask(value))}
                  editable={!busy}
                  keyboardType="number-pad"
                  maxLength={10}
                  placeholder="DD/MM/AAAA"
                />
                <PremiumField
                  label="Horário de encerramento das vendas (HH:MM)"
                  value={fields.salesEndTime}
                  onChangeText={(value) => update("salesEndTime")(timeMask(value))}
                  editable={!busy}
                  keyboardType="number-pad"
                  maxLength={5}
                  placeholder="HH:MM"
                />
                <PremiumMessage message="O período de vendas usa o fuso horário deste aparelho. Horários já salvos são mantidos se não forem editados." />
              </PremiumPanel>}
              {phase.key === "rule" && <PremiumPanel title="Regra do sorteio">
                {mayChooseOrganizerDrawTemplate(draft) ? (
                  <>
                    <PremiumMessage
                      message={
                        selectedRule
                          ? `Loteria Federal: ${selectedRule.name}`
                          : fields.drawRuleTemplateId
                            ? "O modelo já selecionado será mantido."
                            : "Nenhum modelo selecionado. Você pode salvar o rascunho sem uma regra."
                      }
                    />
                    <PremiumButton
                      title={rulesOpen ? "Fechar modelos" : "Escolher modelo da Loteria Federal"}
                      disabled={busy}
                      onPress={() => {
                        setRulesOpen(!rulesOpen);
                        if (!rulesOpen && rules === undefined) void fetchRules();
                      }}
                    />
                    {rulesOpen && rulesBusy && (
                      <ActivityIndicator
                        accessibilityLabel="Carregando modelos"
                        color={theme.accent}
                      />
                    )}
                    {rulesOpen && !!rulesError && (
                      <>
                        <PremiumMessage error message={rulesError} />
                        <PremiumButton
                          title="Tentar carregar modelos novamente"
                          disabled={busy || rulesBusy}
                          onPress={() => void fetchRules()}
                        />
                      </>
                    )}
                    {rulesOpen && !rulesBusy && rules?.length === 0 && (
                      <PremiumMessage message="Nenhum modelo disponível. Seu rascunho ainda pode ser salvo." />
                    )}
                    {rulesOpen &&
                      !rulesBusy &&
                      !busy &&
                      rules?.map((rule) => (
                        <View key={rule.id} style={{ gap: 5 }}>
                          <PremiumChoice
                            label={rule.name}
                            selected={rule.id === fields.drawRuleTemplateId}
                            onPress={() => {
                              update("drawRuleTemplateId")(rule.id);
                              setRulesOpen(false);
                            }}
                          />
                          {rule.description && <PremiumMessage message={rule.description} />}
                        </View>
                      ))}
                  </>
                ) : (
                  <PremiumMessage message="A regra existente será mantida. Use o painel web para editar uma regra personalizada ou mudar a base do sorteio." />
                )}
              </PremiumPanel>}
            </>
          )}
          {wizard && phase.key === "media" && (
            <>
              {!draft && <PremiumMessage message="A foto poderá ser adicionada assim que o primeiro rascunho for salvo." />}
              <PremiumMessage message={Platform.OS === "web"
                ? "Use o aplicativo instalado para enviar a capa. A galeria e a identidade avançada estão no painel web."
                : "Este editor permite enviar a capa. Galeria e identidade visual avançada permanecem no painel web."} />
              {!!draft && Platform.OS !== "web" && (
                <NativeOrganizerDraftCover
                  client={client}
                  accountId={organizerId}
                  revision={revision}
                  campaign={draft}
                  disabled={busy}
                  canStart={() => !saving.current}
                  onBusy={(value) => {
                    sendingCover.current = value;
                    setCoverBusy(value);
                  }}
                  onChange={setDraft}
                />
              )}
            </>
          )}
          {wizard && phase.key === "instant" && (
            <PremiumPanel title="Cotas premiadas do rascunho">
              <PremiumMessage message={!draft || dirty
                ? "Salve os dados do rascunho antes de configurar os números premiados."
                : "Configure as cotas privadas neste rascunho. Isso não apura, entrega nem paga prêmios."} />
              {!!draft && <PremiumButton title="Abrir cotas premiadas" disabled={dirty || operationBusy}
                onPress={() => onPrizes(draft.id)} />}
            </PremiumPanel>
          )}
          {wizard && phase.key === "promotions" && (
            <PremiumPanel title="Promoções do rascunho">
              <PremiumMessage message={!draft || dirty
                ? "Salve o rascunho antes de incluir cupons ou pacotes."
                : "Abra a gestão desta campanha para salvar ofertas como rascunho. Nenhuma promoção é ativada aqui."} />
              {!!draft && <PremiumButton title="Abrir promoções do rascunho" disabled={dirty || operationBusy}
                onPress={() => onPromotions(draft.id)} />}
            </PremiumPanel>
          )}
          {wizard && phase.key === "payment" && (
            <PremiumPanel title="Configurações de pagamento">
              <PremiumMessage message="Salvar este rascunho não configura pagamentos. Use o painel web para revisar as opções disponíveis." />
            </PremiumPanel>
          )}
          {wizard && phase.key === "review" && (
            <PremiumPanel title="Revisão do rascunho">
              <PremiumMessage message={`Campanha: ${fields.title.trim() || "Não informada"}`} />
              <PremiumMessage message={`Prêmio principal: ${fields.mainPrizeName.trim() || "Não informado"}`} />
              <PremiumMessage message={`Cotas: ${reviewQuantities.quantity} · Valor: ${reviewQuantities.amount}`} />
              <PremiumMessage message={`Sorteio: ${fields.drawDate.trim() || "Não informado"} ${fields.drawTime.trim()}`} />
              <PremiumMessage message="Salvar aqui mantém a campanha privada. As exigências de publicação são conferidas separadamente em Situação da campanha." />
            </PremiumPanel>
          )}
          {wizard && step > 0 && (
            <PremiumButton title="Etapa anterior" onPress={() => goStep(step - 1)} disabled={operationBusy} />
          )}
          {wizard && step < draftWizardStages.length - 1 && (
            <PremiumButton title="Próxima etapa" filled onPress={() => goStep(step + 1)} disabled={operationBusy} />
          )}
          {saved && (
            <PremiumButton
              title="Fechar editor"
              disabled={dirty || operationBusy}
              onPress={onSaved}
            />
          )}
        </>
      )}
    </PremiumPage>
  );

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: theme.bg }}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      {formContent}
      {editable && (
        <SafeAreaView
          edges={["left", "right", "bottom"]}
          style={{ backgroundColor: theme.surface, borderTopWidth: 1, borderTopColor: theme.line }}
        >
          <View style={{ gap: 4, paddingHorizontal: 16, paddingVertical: 8, maxWidth: 720, width: "100%", alignSelf: "center" }}>
            <PremiumButton
              filled
              testID="sortex-organizer-draft-save"
              title={copyOnly ? "Salvar campanha" : "Salvar rascunho"}
              busy={busy}
              disabled={coverBusy || creationUncertain}
              onPress={save}
            />
            <PremiumMessage {...saveFeedback} />
          </View>
        </SafeAreaView>
      )}
    </KeyboardAvoidingView>
  );
}

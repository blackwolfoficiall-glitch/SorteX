import { QA_API } from "../api/config";

export const organizerGroups = [
  {
    title: "Gerenciamento",
    entries: [
      { title: "Ganhadores", icon: "🏆", route: "OrganizerWinners" },
      { title: "Pedidos", icon: "🧾", route: "CampaignOrders" },
      { title: "Mini campanhas", icon: "🎟️", route: "OrganizerMiniCampaigns" },
      { title: "Promoções", icon: "🏷️", route: "OrganizerPromotions" },
      { title: "Cotas premiadas", icon: "🎁", route: "OrganizerPrizeTickets", hint: "Consulte suas cotas, o histórico e os rascunhos das campanhas." },
      { title: "Financeiro", icon: "📊", route: "OrganizerFinance" },
    ],
  },
  {
    title: "Crescimento e inteligência",
    entries: [
      { title: "SorteX Ads", icon: "📣", unavailable: "Gerencie anúncios e contas conectadas no painel web." },
      { title: "CRM Intelligence", icon: "👥", unavailable: "Acompanhe contatos e oportunidades no painel web." },
      { title: "IA SorteX", icon: "✦", route: "Copilot" },
      { title: "Afiliados", icon: "🤝", unavailable: "Gerencie afiliados e indicações no painel web." },
      { title: "Comunicação", icon: "💬", unavailable: "Veja as opções de comunicação no painel web." },
      { title: "Live SorteX", icon: "▶", unavailable: "Acompanhe suas transmissões no painel web." },
    ],
  },
  {
    title: "Minha operação",
    entries: [
      { title: "Personalização", icon: "✧", unavailable: "Edite sua marca e a aparência das campanhas no painel web." },
      { title: "Integrações", icon: "🔌", unavailable: "Gerencie os serviços conectados à sua conta no painel web." },
      { title: "Configurações", icon: "⚙", route: "OrganizerSettings", hint: "Abra Perfil, Meu plano e Central Jurídica." },
      { title: "Perfil", icon: "●", route: "OrganizerProfile" },
    ],
  },
] as const;

export const premiumNotices = {
  "Notificações": "As notificações do organizador ainda não aparecem aqui.",
  "Sortear": "Faça a apuração no painel web.",
} as const;


const webRoutes: Readonly<Record<string, string>> = Object.freeze({
  "CRM Intelligence": "/dashboard/crm",
  Integrações: "/dashboard/integracoes",
  Personalização: "/dashboard/personalizacao",
  "Domínio próprio": "/dashboard/personalizacao/dominio",
  "Redes sociais e comunidades": "/dashboard/personalizacao/redes-sociais",
});
export function organizerWebPanelUrl(api: string, module: string) {
  if (api !== QA_API || !Object.hasOwn(webRoutes, module)) return null;
  return "https://sortex-qa-privada.workspace-de-1136.chatgpt.site" + webRoutes[module];
}

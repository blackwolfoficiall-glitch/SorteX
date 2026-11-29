import PublicCampaignView from "@/components/campaigns/PublicCampaignView";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { apiFetch } from "@/lib/auth/server";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Campanha",
  robots: { index: false, follow: false },
};

export default async function CampaignPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ view?: string | string[] }>;
}) {
  const [{ slug }, { view }] = await Promise.all([params, searchParams]);
  // Resolve visibility before rendering any campaign UI or streaming the
  // route. This also gives a direct link a real neutral 404.
  const availability = await apiFetch(`/public/campaigns/${encodeURIComponent(slug)}`);
  if (availability.status === 404 || availability.status === 410) notFound();
  if (!availability.ok) throw new Error("Não foi possível consultar a campanha.");
  const snapshot: { publicationBlocked?: boolean } = await availability.json();
  if (snapshot.publicationBlocked === true) notFound();
  const openTitles = view === "meus-titulos";
  return (
    <PublicCampaignView
      key={slug}
      slug={slug}
      initiallyShowBuyerTitles={openTitles}
    />
  );
}

import { CampaignAdPausePanel } from '@/components/growth/CampaignAdPausePanel';
import AdminResourcePage from '@/components/admin/AdminResourcePage';
import '../usuarios/users-premium.css';

export default function Page() {
  return <><CampaignAdPausePanel admin /><AdminResourcePage mode="campaigns" premiumCampaigns /></>;
}

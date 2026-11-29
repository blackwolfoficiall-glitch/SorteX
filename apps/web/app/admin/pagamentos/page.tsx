import AdminResourcePage from "@/components/admin/AdminResourcePage";
import { PaymentReviewPanel } from "@/components/admin/PaymentReviewPanel";
import "../usuarios/users-premium.css";

export default function Page() {
  return (
    <>
      <PaymentReviewPanel compact />
      <AdminResourcePage mode="payments" premiumPayments />
    </>
  );
}

import Link from "next/link";
import AdminResourcePage from "@/components/admin/AdminResourcePage";
import { PaymentReviewPanel } from "@/components/admin/PaymentReviewPanel";
import "../usuarios/users-premium.css";

export default function Page() {
  return (
    <>
      <div className="mx-6 mt-5 rounded-xl border p-4">
        <Link
          href="/admin/pagamentos/bloqueios"
          className="font-semibold underline"
        >
          Pagamentos em análise por bloqueio
        </Link>
      </div>
      <PaymentReviewPanel compact />
      <AdminResourcePage mode="payments" premiumPayments />
    </>
  );
}

import { LoadingState } from "../../components/LoadingState.tsx";

/** Shown by Next.js while the company list loads (#240). */
export default function CompaniesLoading() {
  return (
    <div className="page-stack">
      <LoadingState message="Şirketler yükleniyor…" />
    </div>
  );
}

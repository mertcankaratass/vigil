import { LoadingState } from "../../../components/LoadingState.tsx";

/** Shown by Next.js while the company page loads its report and statements (#240, #244). */
export default function CompanyLoading() {
  return (
    <div className="page-stack">
      <LoadingState message="Şirket ve tabloları yükleniyor…" />
    </div>
  );
}

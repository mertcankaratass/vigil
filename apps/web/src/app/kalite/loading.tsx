import { LoadingState } from "../../components/LoadingState.tsx";

/** Shown by Next.js while the data quality overview loads (#240). */
export default function QualityLoading() {
  return (
    <div className="page-stack">
      <LoadingState message="Veri kalitesi yükleniyor…" />
    </div>
  );
}

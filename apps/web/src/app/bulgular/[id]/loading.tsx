import { LoadingState } from "../../../components/LoadingState.tsx";

/** Shown by Next.js while a finding detail page loads (#240). */
export default function FindingLoading() {
  return (
    <div className="page-stack">
      <LoadingState message="Bulgu yükleniyor…" />
    </div>
  );
}

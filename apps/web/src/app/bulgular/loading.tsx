import { LoadingState } from "../../components/LoadingState.tsx";

/** Shown by Next.js while the finding list loads (#240). */
export default function FindingsLoading() {
  return (
    <div className="page-stack">
      <LoadingState message="Bulgular yükleniyor…" />
    </div>
  );
}

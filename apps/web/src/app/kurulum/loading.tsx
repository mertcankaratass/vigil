import { LoadingState } from "../../components/LoadingState.tsx";

/** Shown by Next.js while the first-run setup page loads (#240). */
export default function FirstRunLoading() {
  return (
    <div className="page-stack">
      <LoadingState message="Kurulum bilgileri yükleniyor…" />
    </div>
  );
}

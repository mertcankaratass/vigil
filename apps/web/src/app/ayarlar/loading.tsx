import { LoadingState } from "../../components/LoadingState.tsx";

/** Shown by Next.js while the settings page loads (#240). */
export default function SettingsLoading() {
  return (
    <div className="page-stack">
      <LoadingState message="Ayarlar yükleniyor…" />
    </div>
  );
}

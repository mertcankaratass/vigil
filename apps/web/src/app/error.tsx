"use client";

import { ErrorState } from "../components/ErrorState.tsx";

/** Route-level error boundary (#240): shows the shared error view with a retry action. */
export default function AppError({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <div className="page-stack">
      <h1>Bir sorun oluştu</h1>
      <ErrorState message={error.message || "Sayfa yüklenemedi."} onRetry={reset} />
    </div>
  );
}

/**
 * Shared loading state (#240): used by route `loading.tsx` files and inline loading views.
 * Announced politely to screen readers via `<output aria-live="polite">`.
 */
export interface LoadingStateProps {
  message?: string;
  detail?: string;
}

export function LoadingState({ message = "Yükleniyor…", detail }: LoadingStateProps) {
  return (
    <output className="notice state-loading" aria-live="polite">
      <p>{message}</p>
      {detail && <p className="muted">{detail}</p>}
    </output>
  );
}

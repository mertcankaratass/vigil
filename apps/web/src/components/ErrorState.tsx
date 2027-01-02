"use client";

import { Button } from "./primitives.tsx";

/**
 * Shared error state (#240): displays the error message in the common alert style with a retry action.
 * Defaults to reloading the current page so server components can use it without extra wiring;
 * client components and error boundaries can pass `onRetry`.
 */
export interface ErrorStateProps {
  message: string;
  title?: string;
  onRetry?: () => void;
  retryLabel?: string;
}

export function ErrorState({ message, title, onRetry, retryLabel = "Tekrar dene" }: ErrorStateProps) {
  const handleRetry = () => {
    if (onRetry) {
      onRetry();
      return;
    }
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  };

  return (
    <div className="notice notice-error state-error" role="alert">
      <p>{title ? `${title}: ${message}` : message}</p>
      <Button onClick={handleRetry}>{retryLabel}</Button>
    </div>
  );
}

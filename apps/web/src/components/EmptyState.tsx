import type { ReactNode } from "react";

/**
 * Shared empty state (#240): neutral notice when a list, section, or page has nothing to show.
 * Uses neutral wording — no data or no match is a valid state, not an error.
 */
export interface EmptyStateProps {
  title: string;
  description?: string;
  action?: ReactNode;
  label?: string;
}

export function EmptyState({ title, description, action, label }: EmptyStateProps) {
  return (
    <section className="notice state-empty" aria-label={label}>
      <p>{title}</p>
      {description && <p className="muted">{description}</p>}
      {action && <p>{action}</p>}
    </section>
  );
}

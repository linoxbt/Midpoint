/** The Midpoint mark: two halves meeting at a point. */
export function Mark({ className = "size-5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={className} fill="none">
      <path d="M11 4a8 8 0 0 0 0 16" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M13 20a8 8 0 0 0 0-16" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" opacity="0.45" />
      <circle cx="12" cy="12" r="2.2" fill="currentColor" />
    </svg>
  );
}

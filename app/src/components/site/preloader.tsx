"use client";

import { useEffect } from "react";

/**
 * Decides before first paint whether the curtain plays: once per browser
 * session, never with reduced motion. It sets `intro` on <html>, which shows
 * the curtain and holds the hero's reveals until it lifts.
 */
export const INTRO_SCRIPT = `try{var d=document.documentElement;d.classList.add('js');if(!sessionStorage.getItem('midpoint:intro')&&!matchMedia('(prefers-reduced-motion: reduce)').matches){d.classList.add('intro');sessionStorage.setItem('midpoint:intro','1')}}catch(e){}`;

/**
 * The first visit's curtain: a ring draws around the mark on ink, then the
 * curtain lifts. It ignores the pointer, so it never blocks a click.
 */
export function Preloader() {
  useEffect(() => {
    const root = document.documentElement;
    if (!root.classList.contains("intro")) return;
    const t = setTimeout(() => root.classList.remove("intro"), 2200);
    return () => clearTimeout(t);
  }, []);

  return (
    <div aria-hidden className="preloader pointer-events-none fixed inset-0 z-[100] hidden place-items-center bg-ink text-surface">
      <div className="preloader-mark relative size-24">
        <svg viewBox="0 0 100 100" className="absolute inset-0 size-full -rotate-90" fill="none">
          <circle cx="50" cy="50" r="48" stroke="currentColor" strokeOpacity="0.14" strokeWidth="1" />
          <circle
            className="preloader-ring"
            cx="50"
            cy="50"
            r="48"
            stroke="currentColor"
            strokeWidth="1.25"
            pathLength={1}
            strokeDasharray="1"
          />
        </svg>
        <svg viewBox="0 0 24 24" className="absolute inset-0 m-auto size-9" fill="none">
          <path d="M11 4a8 8 0 0 0 0 16" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          <path d="M13 20a8 8 0 0 0 0-16" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" opacity="0.35" />
          <circle cx="12" cy="12" r="2.3" fill="currentColor" />
        </svg>
      </div>
    </div>
  );
}

"use client";

import { useEffect } from "react";

/** The tab title once the page knows what it shows: /d/ and /b/ links show whichever account the address holds. */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = `${title} · Midpoint`;
  }, [title]);
}

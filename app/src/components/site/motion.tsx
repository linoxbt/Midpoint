"use client";

import Lenis from "lenis";
import { useEffect } from "react";

/**
 * The public site's motion: Lenis smooth scrolling, reveals as sections enter
 * the viewport, statement words that light up with scroll progress, and the
 * scroll position the orbit turns with (--scroll on <html>). Everything is
 * skipped for visitors who prefer reduced motion.
 */
export function SiteMotion() {
  useEffect(() => {
    const root = document.documentElement;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const reveals = [...document.querySelectorAll<HTMLElement>("[data-reveal]")];
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            e.target.setAttribute("data-in", "");
            observer.unobserve(e.target);
          }
        }
      },
      { rootMargin: "0px 0px -12% 0px", threshold: 0.12 },
    );
    for (const el of reveals) observer.observe(el);

    // The words' wrapper carries --progress; React never renders its style, so hydration is untouched.
    const statements = [...document.querySelectorAll<HTMLElement>("[data-words] > [data-progress]")];
    const update = () => {
      const vh = window.innerHeight;
      root.style.setProperty("--scroll", String(Math.min(1, window.scrollY / (vh * 2.5))));
      for (const el of statements) {
        const r = el.getBoundingClientRect();
        // 0 when the block's top reaches 85% of the viewport, 1 when its bottom reaches 45%.
        const p = (vh * 0.85 - r.top) / (vh * 0.4 + r.height);
        el.style.setProperty("--progress", String(Math.max(0, Math.min(1, p))));
      }
    };
    update();

    if (reduce) {
      for (const el of statements) el.style.setProperty("--progress", "1");
      return () => observer.disconnect();
    }

    const lenis = new Lenis({ duration: 1.15, easing: (t) => 1 - Math.pow(1 - t, 4), anchors: { offset: -88 } });
    lenis.on("scroll", update);
    let frame = 0;
    const raf = (time: number) => {
      lenis.raf(time);
      frame = requestAnimationFrame(raf);
    };
    frame = requestAnimationFrame(raf);
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", update);
      lenis.destroy();
      observer.disconnect();
    };
  }, []);
  return null;
}

/** Splits a statement into words whose opacity follows the block's scroll progress. */
export function Words({ text, className }: { text: string; className?: string }) {
  const words = text.split(" ");
  return (
    <p data-words className={className} style={{ "--n": words.length } as React.CSSProperties}>
      <span data-progress>
        {words.map((w, i) => (
          <span key={i} className="w" style={{ "--i": i } as React.CSSProperties}>
            {w}{" "}
          </span>
        ))}
      </span>
    </p>
  );
}

import type { ReactNode } from "react";

/** The title block every app page opens with. */
export function PageHeader({ title, children, actions }: { title: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-8 flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="max-w-2xl">
        <h1 className="text-[32px] leading-[1.05] font-medium tracking-[-0.04em] sm:text-[40px]">{title}</h1>
        {children ? <p className="mt-2 text-[15px] leading-relaxed text-slate">{children}</p> : null}
      </div>
      {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
    </div>
  );
}

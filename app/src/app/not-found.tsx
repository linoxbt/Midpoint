import Link from "next/link";

import { Mark } from "@/components/mark";

export default function NotFound() {
  return (
    <main className="mx-auto flex w-full max-w-xl flex-1 flex-col justify-center gap-4 px-5 py-20">
      <Link href="/" className="flex items-center gap-2 text-[15px] font-medium tracking-[-0.03em]">
        <Mark />
        Midpoint
      </Link>
      <h1 className="text-2xl font-medium tracking-[-0.03em]">Not found</h1>
      <p className="text-slate">That link does not point to a deal, a buy request or a page on Midpoint.</p>
      <p className="flex gap-4 text-sm">
        <Link href="/app/market" className="underline underline-offset-4">
          Open deals
        </Link>
        <Link href="/app/requests" className="underline underline-offset-4">
          Buy requests
        </Link>
      </p>
    </main>
  );
}

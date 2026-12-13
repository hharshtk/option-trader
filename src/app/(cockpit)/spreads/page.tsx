import type { Metadata } from "next";
import { Suspense } from "react";
import { WorkspaceSkeleton } from "@/components/ui";
import { requireSession } from "@/lib/cockpit";
import { SpreadDesk } from "./spread-desk";

export const metadata: Metadata = { title: "Paper spreads" };

export default function SpreadsPage() {
  return (
    <Suspense fallback={<WorkspaceSkeleton title="Paper spreads" panels={3} />}>
      <Desk />
    </Suspense>
  );
}

async function Desk() {
  await requireSession();
  return <SpreadDesk />;
}

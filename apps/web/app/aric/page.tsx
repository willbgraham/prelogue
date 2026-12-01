import type { Metadata } from "next";
import { SiteHeader } from "@/components/SiteHeader";
import { Screening } from "@/components/Screening";

// A private page for a prospective partner: writers' reads as videos, behind a password, only those
// whose writers have said yes (supabase/functions/_shared/screening.ts).
// Nothing links here and search engines are asked to leave it out. The page holds no videos itself:
// the screening function (supabase/functions/screening) checks the password and only then hands out
// the videos' links. The password is a project secret, never in this repository (it is public).
export const metadata: Metadata = {
  title: "Table reads - Prelogue Studio",
  robots: {
    index: false,
    follow: false,
    nocache: true,
    googleBot: { index: false, follow: false },
  },
};

export default function AricPage() {
  return (
    <>
      <SiteHeader />
      <Screening />
    </>
  );
}

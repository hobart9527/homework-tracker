import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

interface PrepLayoutProps {
  children: React.ReactNode;
  params: { locale: string };
}

/**
 * Server-side self-gate for the dedicated Prep space (design.md, "UI routes
 * and entry gating"). A signed-out visitor goes to child-login; a signed-in
 * child with `prep_enabled = false` never sees any Prep UI and is redirected
 * home before any Prep data request runs (SCEN-ACT-05). The middleware
 * `/prep` auth redirect is defense in depth; this layout is the gate that
 * knows about `prep_enabled`.
 */
export default async function PrepLayout({
  children,
  params,
}: PrepLayoutProps) {
  const { locale } = params;
  const supabase = await createClient();

  const {
    data: { session },
  } = await supabase.auth.getSession();

  if (!session) {
    redirect(`/${locale}/child-login`);
  }

  const { data: childRow } = await supabase
    .from("children")
    .select("id, prep_enabled")
    .eq("id", session.user.id)
    .maybeSingle();

  if (!childRow) {
    redirect(`/${locale}/login`);
  }
  if (!childRow.prep_enabled) {
    redirect(`/${locale}`);
  }

  return <div className="min-h-screen bg-cream-50">{children}</div>;
}

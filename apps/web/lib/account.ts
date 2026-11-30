import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * The signed-in writer's own account: their plan, its status and renewal date,
 * their credit balance, and whether they have a billing account with Stripe.
 *
 * These are kept on public.users, but nobody reads them there except the
 * server (supabase/migrations/20261130110000_users_private_columns.sql). The
 * site's public key, which is in every page, used to read every column of
 * every account: anyone could list who pays, on which plan, with what balance
 * and which Stripe ids. Now the table answers visitors and signed-in users
 * with the public profile columns only, and a writer reads their own private
 * fields through my_account(), which answers only for the caller.
 */
export interface MyAccount {
  plan: string | null;
  plan_status: string | null;
  plan_renews_at: string | null;
  credits_balance: number | null;
  notification_preferences: Record<string, unknown> | null;
  /** They have a Stripe customer (so billing history can be opened). The id itself is not handed out. */
  has_billing_account: boolean;
}

/**
 * The caller's own account, or null when no one is signed in (or the account
 * has no row yet). A read that fails is thrown, not answered with null, so a
 * caller that must not guess can tell "no answer" from "no plan".
 */
export async function myAccount(client: SupabaseClient): Promise<MyAccount | null> {
  const { data, error } = await client.rpc("my_account").maybeSingle();
  if (error) throw error;
  return (data as MyAccount | null) ?? null;
}

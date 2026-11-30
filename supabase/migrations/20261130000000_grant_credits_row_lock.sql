-- A plan's monthly credits could be granted twice.
--
-- grant_credits, asked to bring a balance UP TO an allowance, read the balance
-- and then added the difference, without holding the row in between. Stripe
-- tells us about a new subscription with two notices that both start a period
-- (the subscription created, its first invoice paid), and they are handled
-- side by side. If both read the balance before either wrote, both added the
-- full allowance: 450 credits for a 225 plan, with two rows in the ledger.
-- It takes the two reads to fall within the same instant, so it is rare; it
-- has not happened (every plan grant on record is single).
--
-- The read now takes the row (FOR UPDATE). A second grant waits for the first
-- to finish, then sees the balance already at the allowance and adds nothing.
-- Nothing else about the function changes: same arguments, same result, same
-- ledger rows, same owner and grants (create or replace keeps them).

create or replace function public.grant_credits(
  p_user uuid, p_credits int, p_reason text, p_ref text default null,
  p_set_to_at_least boolean default false
)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare new_balance int; delta int;
begin
  if p_set_to_at_least then
    select greatest(0, p_credits - credits_balance) into delta
      from public.users where id = p_user
      for update;
  else
    delta := p_credits;
  end if;
  if delta is null then return 0; end if;

  update public.users
     set credits_balance = credits_balance + delta,
         credits_granted_at = now()
   where id = p_user
   returning credits_balance into new_balance;

  if new_balance is null then return 0; end if;

  if delta <> 0 then
    insert into public.credit_ledger (user_id, delta, reason, ref, balance_after)
    values (p_user, delta, p_reason, p_ref, new_balance);
  end if;
  return new_balance;
end;
$$;

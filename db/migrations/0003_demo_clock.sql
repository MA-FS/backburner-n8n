-- Demo clock. A tenant can run on its own clock (tenants.meta.clock_now, set at clock_set_at), which keeps
-- ticking from the moment it was set. The hosted demo pins each visitor workspace to the moment the replay
-- recordings were made, so a scenario behaves the same on any day and at any hour; tests use it to land on
-- window edges and DST changes. Without a clock the tenant runs on real time.
--
-- Every business-time decision reads this one function: send windows (sub-send-sms, the outbox drain), the
-- agent's "today", the calendar search and the campaign gates. Infrastructure timing (leases, debounce,
-- retries) stays on real time.
CREATE OR REPLACE FUNCTION demo_now(p_tenant text) RETURNS timestamptz
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT (t.meta->>'clock_now')::timestamptz + (now() - COALESCE((t.meta->>'clock_set_at')::timestamptz, now()))
     FROM tenants t
     WHERE t.tenant_id = p_tenant AND t.meta ? 'clock_now'),
    now())
$$;

create extension if not exists pg_cron with schema pg_catalog;
grant usage on schema cron to postgres;
grant all privileges on all tables in schema cron to postgres;

alter table public.shared_status
	add column taped_at timestamptz,
	add column planned_tape_on_time timestamptz,
	add column planned_tape_on_tz text,
	add column wife_status_updated_at timestamptz,
	add column wife_status_expires_at timestamptz,
	add column wife_status_reset_reason text check (wife_status_reset_reason in ('manual', 'expired'));

-- The hosted project has an extra last_updated trigger. One trigger now owns all timestamps.
drop trigger if exists trg_shared_status_last_updated on public.shared_status;
drop trigger if exists enforce_shared_status_role on public.shared_status;

-- The legacy row only has a shared timestamp. Use it as the best available starting point.
update public.shared_status
set taped_at = case when husband_is_taped then last_updated end,
	wife_status_updated_at = last_updated,
	wife_status_expires_at = last_updated + case wife_status
		when 'ready_now' then interval '6 hours'
		when 'interested_later' then interval '18 hours'
	end;

alter table public.shared_status
	alter column wife_status_updated_at set default now(),
	alter column wife_status_updated_at set not null;

create or replace function public.enforce_shared_status_role()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
	-- Adjust these defaults for future signals. Existing deadlines stay as saved.
	ready_lifetime constant interval := interval '6 hours';
	maybe_lifetime constant interval := interval '18 hours';
	actor public.app_role;
	changed_at timestamptz := clock_timestamp();
	cron_expiration boolean := auth.uid() is null and current_user = 'postgres';
begin
	select role into actor from public.profiles where id = auth.uid();
	if actor is null and not cron_expiration then
		raise exception 'Only profiled users can update shared status' using errcode = '42501';
	end if;

	if new.id is distinct from old.id or new.taped_at is distinct from old.taped_at
		or new.wife_status_expires_at is distinct from old.wife_status_expires_at then
		raise exception 'Shared status timestamps are managed by the server' using errcode = '42501';
	end if;

	if actor is distinct from 'husband' and (
		new.husband_is_taped is distinct from old.husband_is_taped
		or new.tape_estimated_off is distinct from old.tape_estimated_off
		or new.planned_tape_on_time is distinct from old.planned_tape_on_time
		or new.planned_tape_on_tz is distinct from old.planned_tape_on_tz
	) then
		raise exception 'Only Matt can change tape status and schedules' using errcode = '42501';
	end if;

	if actor = 'husband' then
		if new.planned_tape_on_time is distinct from old.planned_tape_on_time
			or new.planned_tape_on_tz is distinct from old.planned_tape_on_tz then
			if new.planned_tape_on_time is null then
				new.planned_tape_on_tz := null;
			elsif new.husband_is_taped or not isfinite(new.planned_tape_on_time)
				or new.planned_tape_on_time <= changed_at then
				raise exception 'Choose a future tape-on time while not taped' using errcode = '22023';
			elsif not exists (
				select 1 from pg_catalog.pg_timezone_names where name = new.planned_tape_on_tz
			) then
				raise exception 'Choose a valid time zone for tape-on' using errcode = '22023';
			end if;
		end if;

		if new.husband_is_taped then
			new.taped_at := case when old.husband_is_taped then coalesce(old.taped_at, old.last_updated)
				else changed_at end;
			new.planned_tape_on_time := null;
			new.planned_tape_on_tz := null;
		else
			new.taped_at := null;
			new.tape_estimated_off := null;
		end if;
	end if;

	if new.wife_status_reset_reason is distinct from old.wife_status_reset_reason
		and new.wife_status_reset_reason is not null then
		if new.wife_status is distinct from 'not_ready'
			or old.wife_status not in ('ready_now', 'interested_later')
			or old.wife_status_reset_reason is not null
			or new.wife_status_updated_at is distinct from old.wife_status_updated_at then
			raise exception 'Only an active readiness signal can be cleared' using errcode = '22023';
		end if;

		if new.wife_status_reset_reason = 'expired' then
			if not cron_expiration or old.wife_status_expires_at is null
				or old.wife_status_expires_at > changed_at then
				raise exception 'Only the server can expire a due signal' using errcode = '42501';
			end if;
			new.wife_status_updated_at := old.wife_status_expires_at;
		elsif new.wife_status_reset_reason = 'manual' and actor is not null then
			new.wife_status_updated_at := changed_at;
		else
			raise exception 'Only profiled users can clear a signal' using errcode = '42501';
		end if;
		new.wife_status_expires_at := null;
	elsif new.wife_status is distinct from old.wife_status
		or new.wife_status_updated_at is distinct from old.wife_status_updated_at
		or new.wife_status_reset_reason is distinct from old.wife_status_reset_reason then
		if actor is distinct from 'wife' then
			raise exception 'Only the wife can set a readiness signal' using errcode = '42501';
		end if;
		new.wife_status_updated_at := changed_at;
		new.wife_status_reset_reason := null;
		new.wife_status_expires_at := changed_at + case new.wife_status
			when 'ready_now' then ready_lifetime
			when 'interested_later' then maybe_lifetime
		end;
	end if;

	new.last_updated := changed_at;
	return new;
end;
$$;

create trigger enforce_shared_status_role
	before update on public.shared_status
	for each row execute function public.enforce_shared_status_role();

-- Selecting the same option again is a new signal. The trigger assigns the actual deadline.
create function public.set_wife_readiness(next_status public.wife_status)
returns setof public.shared_status
language sql
security invoker
set search_path = ''
as $$
	update public.shared_status
	set wife_status = next_status, wife_status_updated_at = clock_timestamp()
	where id = 1
	returning *;
$$;

revoke execute on function public.set_wife_readiness(public.wife_status) from public, anon;
grant execute on function public.set_wife_readiness(public.wife_status) to authenticated;

-- The existing quiet-hours screen needs write access limited to these three settings.
alter table public.profiles
	add column if not exists quiet_hours_start time,
	add column if not exists quiet_hours_end time,
	add column if not exists quiet_hours_tz text;

revoke update on public.profiles from public, anon, authenticated;
grant update (quiet_hours_start, quiet_hours_end, quiet_hours_tz) on public.profiles to authenticated;

create policy "Wife can update her quiet hours"
	on public.profiles for update to authenticated
	using (auth.uid() = id and role = 'wife')
	with check (auth.uid() = id and role = 'wife');

select cron.schedule('expire-wife-readiness', '* * * * *', $cron$
	update public.shared_status
	set wife_status = 'not_ready', wife_status_reset_reason = 'expired'
	where id = 1 and wife_status_expires_at <= statement_timestamp();
$cron$);

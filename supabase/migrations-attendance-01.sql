-- ATTENDANCE UPGRADE, STEP 1 of 2. ADDITIVE ONLY. Review, then run yourself in Supabase SQL Editor.
-- Safe to run while the CURRENT worker is live: it keeps the old unique index
-- (student_id, attendance_date) so the old on_conflict save keeps working.
-- Existing rows are kept; they become state='final', subject='' (whole-batch attendance).

begin;

-- 1. New columns (all have defaults, so existing rows are untouched)
alter table public.attendance add column if not exists subject text not null default '';
alter table public.attendance add column if not exists state text not null default 'final';
alter table public.attendance add column if not exists updated_by uuid references public.profiles(id);

-- 2. Allow N/A (old values late/leave stay valid so existing data is not invalidated)
alter table public.attendance drop constraint if exists attendance_status_check;
alter table public.attendance add constraint attendance_status_check
  check (status = any (array['present','absent','na','late','leave']));

alter table public.attendance drop constraint if exists attendance_state_check;
alter table public.attendance add constraint attendance_state_check
  check (state in ('draft','final'));

-- 3. New uniqueness: one row per student + date + subject (prevents duplicates per session)
create unique index if not exists attendance_student_date_subject_uq
  on public.attendance (student_id, attendance_date, subject);

-- 4. Audit log of every change
create table if not exists public.attendance_audit_log (
  id uuid primary key default gen_random_uuid(),
  institute_id uuid,
  attendance_id uuid,
  student_id uuid not null,
  batch_id uuid,
  attendance_date date not null,
  subject text not null default '',
  action text not null check (action in ('insert','update','delete')),
  old_status text,
  new_status text,
  old_state text,
  new_state text,
  changed_by uuid,
  changed_at timestamptz not null default now()
);
create index if not exists attendance_audit_student_idx on public.attendance_audit_log (student_id, attendance_date);
create index if not exists attendance_audit_institute_idx on public.attendance_audit_log (institute_id, changed_at desc);

create or replace function public.log_attendance_change() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    insert into public.attendance_audit_log(institute_id, attendance_id, student_id, batch_id, attendance_date, subject,
      action, new_status, new_state, changed_by)
    values (new.institute_id, new.id, new.student_id, new.batch_id, new.attendance_date, new.subject,
      'insert', new.status, new.state, coalesce(new.updated_by, new.marked_by));
    return new;
  elsif tg_op = 'UPDATE' then
    if old.status is distinct from new.status or old.state is distinct from new.state then
      insert into public.attendance_audit_log(institute_id, attendance_id, student_id, batch_id, attendance_date, subject,
        action, old_status, new_status, old_state, new_state, changed_by)
      values (new.institute_id, new.id, new.student_id, new.batch_id, new.attendance_date, new.subject,
        'update', old.status, new.status, old.state, new.state, coalesce(new.updated_by, new.marked_by));
    end if;
    new.updated_at = now();
    return new;
  else
    insert into public.attendance_audit_log(institute_id, attendance_id, student_id, batch_id, attendance_date, subject,
      action, old_status, old_state, changed_by)
    values (old.institute_id, old.id, old.student_id, old.batch_id, old.attendance_date, old.subject,
      'delete', old.status, old.state, old.updated_by);
    return old;
  end if;
end $$;

drop trigger if exists attendance_audit_trg on public.attendance;
create trigger attendance_audit_trg
  before insert or update or delete on public.attendance
  for each row execute function public.log_attendance_change();

-- 5. RLS: audit log readable by admins of the same institute only; writes come only from the trigger.
alter table public.attendance_audit_log enable row level security;
drop policy if exists admin_read_attendance_audit on public.attendance_audit_log;
create policy admin_read_attendance_audit on public.attendance_audit_log for select to authenticated
  using (institute_id = (select public.current_user_institute()) and (select public.is_institute_admin()));

commit;

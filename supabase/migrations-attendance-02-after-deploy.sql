-- ATTENDANCE UPGRADE, STEP 2 of 2.
-- RUN ONLY AFTER the new worker (which saves with on_conflict=student_id,attendance_date,subject) is deployed
-- and you have confirmed attendance saving works. Until then the old unique index must stay.
-- This lets one student have separate attendance for different subjects on the same day.
-- It drops an INDEX only; no data is deleted.

drop index if exists public.attendance_student_date_uq;

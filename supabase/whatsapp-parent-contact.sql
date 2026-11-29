
-- Parent WhatsApp contact details
ALTER TABLE public.profiles
ADD COLUMN IF NOT EXISTS whatsapp_number TEXT,
ADD COLUMN IF NOT EXISTS whatsapp_opt_in BOOLEAN NOT NULL DEFAULT FALSE;

-- Make this migration safe to run again
ALTER TABLE public.profiles
DROP CONSTRAINT IF EXISTS profiles_whatsapp_number_format_check;

ALTER TABLE public.profiles
ADD CONSTRAINT profiles_whatsapp_number_format_check
CHECK (
  whatsapp_number IS NULL
  OR whatsapp_number ~ '^\+[1-9][0-9]{7,14}$'
);

CREATE INDEX IF NOT EXISTS profiles_parent_whatsapp_lookup_idx
ON public.profiles (institute_id, whatsapp_number)
WHERE role = 'parent'
AND whatsapp_opt_in = TRUE
AND whatsapp_number IS NOT NULL;

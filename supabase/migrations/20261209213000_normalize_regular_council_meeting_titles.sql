-- Keep the meeting type (and the slug generated from it) unchanged.
CREATE FUNCTION public.normalize_regular_council_meeting_title()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.type = 'Regular Council'
    AND NEW.title ~* '^[[:space:]]*regular[[:space:]]+council([[:space:]]+meeting)?[[:space:]]*$' THEN
    NEW.title := 'Regular Council Meeting';
  ELSIF NEW.type = 'Special Council'
    AND NEW.title ~* '^[[:space:]]*regular[[:space:]]+council[[:space:]]*$' THEN
    -- Official agenda covers show these two legacy archive titles are incorrect.
    -- https://langford.ca/wp-content/uploads/2021/05/20170608-Special-Council-Agenda-Package.pdf
    -- https://langford.ca/wp-content/uploads/2021/05/20181105-Inaugural-Agenda-Package.pdf
    IF NEW.id = 110 AND NEW.meeting_date = DATE '2017-06-08' THEN
      NEW.title := 'Special Council Meeting';
    ELSIF NEW.id = 339 AND NEW.meeting_date = DATE '2018-11-05' THEN
      NEW.title := 'Inaugural Council Meeting';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER normalize_regular_council_meeting_title
BEFORE INSERT OR UPDATE OF title, type ON public.meetings
FOR EACH ROW EXECUTE FUNCTION public.normalize_regular_council_meeting_title();

-- Reuse the same policy for existing records, without touching customized titles.
UPDATE public.meetings SET title = 'Regular Council Meeting'
WHERE type = 'Regular Council'
  AND title <> 'Regular Council Meeting'
  AND title ~* '^[[:space:]]*regular[[:space:]]+council([[:space:]]+meeting)?[[:space:]]*$';

-- Fire the title trigger only for the two verified legacy mismatches; preserve
-- their types and URLs, including the inaugural meeting's old special slug.
UPDATE public.meetings SET title = title
WHERE type = 'Special Council' AND title = 'Regular Council'
  AND ((id = 110 AND meeting_date = DATE '2017-06-08')
    OR (id = 339 AND meeting_date = DATE '2018-11-05'));

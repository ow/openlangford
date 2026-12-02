-- Remove an import-time note from the public summary, not from the underlying
-- transcript or source records. Official minutes are now available separately.
UPDATE public.meetings
SET summary = array_to_string(
    array_remove(
        string_to_array(summary, E'\n'),
        '- These notes are based on the public portion captured by minutes.emc2.build. The transcript is machine-generated; official minutes were not available at the time of import.'
    ),
    E'\n'
)
WHERE id = 408
  AND '- These notes are based on the public portion captured by minutes.emc2.build. The transcript is machine-generated; official minutes were not available at the time of import.'
      = ANY (string_to_array(summary, E'\n'));

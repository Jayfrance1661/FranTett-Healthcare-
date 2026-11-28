SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public'
  AND (
      table_name ILIKE '%notification%'
      OR table_name ILIKE '%reminder%'
      OR table_name ILIKE '%token%'
      OR table_name ILIKE '%payment%'
  )
ORDER BY table_name;

SELECT
    indexname,
    indexdef
FROM pg_indexes
WHERE tablename = 'payments'
ORDER BY indexname;

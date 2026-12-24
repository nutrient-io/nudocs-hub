-- Run unchanged on the locked source, private verification container and
-- recovery database before intentionally rewriting permissions.
CREATE TEMP TABLE nhub_inventory(tbl text PRIMARY KEY, n bigint NOT NULL);
DO $inventory$
DECLARE obj record;
BEGIN
 FOR obj IN SELECT schemaname,tablename FROM pg_tables
            WHERE schemaname NOT IN ('information_schema','pg_catalog') AND schemaname !~ '^pg_'
 LOOP
   EXECUTE format('INSERT INTO pg_temp.nhub_inventory SELECT %L, count(*) FROM %I.%I',
     obj.schemaname||'.'||obj.tablename,obj.schemaname,obj.tablename);
 END LOOP;
END
$inventory$;
SELECT json_build_object(
 'Format',2,'PGDump',:'pg_dump_version','PGServer',current_setting('server_version_num')::int,
 'Rows',(SELECT json_object_agg(tbl,n ORDER BY tbl) FROM pg_temp.nhub_inventory),
 'Ledger',(SELECT hash FROM drizzle.__drizzle_migrations),
 'LedgerTime',(SELECT created_at FROM drizzle.__drizzle_migrations),
 'Inventory',(SELECT encode(sha256(convert_to(coalesce(string_agg(storage_key||'|'||size::text||'|'||sha256||chr(10),'' ORDER BY storage_key COLLATE "C"),''),'UTF8')),'hex') FROM public.blobs),
 'BlobBytes',(SELECT coalesce(sum(size),0) FROM public.blobs),
 'Versions',(SELECT encode(sha256(convert_to(coalesce(string_agg(item_id::text||'|'||number::text||'|'||id::text||chr(10),'' ORDER BY item_id,number),''),'UTF8')),'hex') FROM public.versions)
);

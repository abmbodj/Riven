-- Schema fingerprint for drift checks (docs/verification/schema-drift.md). Read-only.
-- Production: Management API POST /v1/projects/<ref>/database/query/read-only.
-- Local: psql "$DB" -At -c "select json_agg(t) from (<this query>) t"
with objs(kind, name, def) as (
  select 'table', c.relname, c.relkind::text || ' rls=' || c.relrowsecurity
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind in ('r','p','v','m')
  union all
  select 'column', c.relname || '.' || a.attname,
         format_type(a.atttypid, a.atttypmod) || case when a.attnotnull then ' not null' else '' end
         || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '')
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where n.nspname = 'public' and c.relkind in ('r','p') and a.attnum > 0 and not a.attisdropped
  union all
  select 'constraint', c.relname || '.' || con.conname, pg_get_constraintdef(con.oid)
    from pg_constraint con join pg_class c on c.oid = con.conrelid join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public'
  union all
  select 'index', indexname, indexdef from pg_indexes where schemaname = 'public'
  union all
  select 'function', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', md5(pg_get_functiondef(p.oid))
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.prokind in ('f','p')
     and not exists (select 1 from pg_depend dep where dep.objid = p.oid and dep.deptype = 'e')
  union all
  select 'trigger', c.relname || '.' || t.tgname, pg_get_triggerdef(t.oid)
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and not t.tgisinternal
  union all
  select 'policy', tablename || '.' || policyname, cmd || ' ' || permissive || ' ' || roles::text || ' using=' || coalesce(qual, '') || ' check=' || coalesce(with_check, '')
    from pg_policies where schemaname = 'public'
  union all
  select 'view', viewname, md5(definition) from pg_views where schemaname = 'public'
  union all
  select 'grant', table_name || '.' || grantee, string_agg(privilege_type, ',' order by privilege_type)
    from information_schema.role_table_grants
   where table_schema = 'public' and grantee in ('anon','authenticated','service_role')
   group by table_name, grantee
  union all
  select 'bucket', id, 'public=' || public from storage.buckets
  union all
  select 'publication', tablename, pubname from pg_publication_tables where schemaname = 'public'
  union all
  select 'cron', jobname, schedule || ' ' || md5(command) from cron.job
  union all
  select 'extension', extname, '' from pg_extension
)
select kind, name, def from objs order by kind, name

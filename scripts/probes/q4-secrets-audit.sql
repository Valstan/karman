-- Q4-ревизия доступов (директива brain 24.12, срок 09.01.2027): сводка secrets_audit
-- за 90 дней с 24.09.2026 + инвентарь токенов и личностей + предложенные выдачи.
--
-- Файл идёт в scripts/probes/ и запускается ТОЛЬКО через .github/workflows/prod-probe.yml
-- (машинный dispatch, ветка main). Внутри — только SELECT. Слов записи нет, а сессия
-- psql дополнительно открывается в режиме default_transaction_read_only.
--
-- ЧТО НЕ ВЫВОДИТСЯ (осознанно): тексты аудита (`detail`), префиксы и имена ключей,
-- хэши токенов, значения секретов. В логе воркфлоу — только счётчики, id, комнаты и даты:
-- логи публичного репозитория публичны.

select 'A_аудит_всего' as счётчик,
       count(*)::text as значение,
       min(at)::text as от,
       max(at)::text as до
from secrets_audit;

select 'B_аудит_90дн_по_типам' as счётчик, action as тип, count(*)::text as значение
from secrets_audit
where at >= timestamptz '2026-09-24 00:00:00+00'
group by action
order by 3 desc;

select 'C_аудит_90дн_всего' as счётчик, count(*)::text as значение
from secrets_audit
where at >= timestamptz '2026-09-24 00:00:00+00';

select 'D_комнаты' as счётчик,
       p.slug as комната,
       count(distinct t.id) filter (where t.revoked_at is null)::text as живых_токенов,
       count(distinct t.id) filter (where t.revoked_at is null and t.can_write)::text as rw_токенов,
       count(distinct i.id) filter (where i.revoked_at is null)::text as личностей
from secrets_project p
left join secrets_token t on t.project_id = p.id
left join passport_identity i on i.project_id = p.id
group by p.slug
order by 2;

select 'E_токены_неиспользованные' as счётчик,
       t.id::text as id,
       p.slug as комната,
       t.can_write::text as rw,
       t.created_at::text as выдан,
       t.expires_at::text as срок,
       'никогда' as последнее_использование
from secrets_token t
join secrets_project p on p.id = t.project_id
where t.revoked_at is null
  and t.last_used_at is null
order by t.created_at;

select 'F_неиспользованных_старше_30дн' as счётчик, count(*)::text as значение
from secrets_token
where revoked_at is null
  and last_used_at is null
  and created_at < now() - interval '30 days';

select 'G_личности_неиспользованные' as счётчик,
       i.id::text as id,
       p.slug as комната,
       i.label as метка,
       i.can_write::text as rw,
       i.created_at::text as заведена,
       coalesce((select max(t2.last_used_at)::text from secrets_token t2 where t2.identity_id = i.id), 'никогда') as последнее_использование
from passport_identity i
join secrets_project p on p.id = i.project_id
where i.revoked_at is null
order by i.created_at;

select 'H_выдачи_предложенные' as счётчик,
       g.id::text as id,
       sp.slug as источник,
       tp.slug as получатель,
       g.alias_key as alias,
       g.created_at::text as предложена
from secrets_grant g
join secrets_project sp on sp.id = g.source_project_id
join secrets_project tp on tp.id = g.target_project_id
where g.accepted_at is null
  and g.revoked_at is null
order by g.created_at;

select 'I_выдачи_предложенные_старше_14дн' as счётчик, count(*)::text as значение
from secrets_grant
where accepted_at is null
  and revoked_at is null
  and created_at < now() - interval '14 days';

select 'J_brain_аудит_90дн' as счётчик, a.action as тип, count(*)::text as значение
from secrets_audit a
join secrets_project p on p.id = a.project_id
where p.slug = 'brain'
  and a.at >= timestamptz '2026-09-24 00:00:00+00'
group by a.action
order by 3 desc;

select 'K_brain_токены' as счётчик,
       t.id::text as id,
       t.can_write::text as rw,
       t.created_at::text as выдан,
       coalesce(t.last_used_at::text, 'никогда') as последнее_использование,
       t.revoked_at::text as отозван
from secrets_token t
join secrets_project p on p.id = t.project_id
where p.slug = 'brain'
order by t.created_at;

select 'L_еса_личности' as счётчик, issuer as издатель, count(*)::text as значение
from auth_oidc_identity
where revoked_at is null
group by issuer;

select 'M_древо_семьи_люди_с_годом' as счётчик, count(*)::text as значение
from family_person
where user_id = 1
  and born <> '';

select 'N_размер_бд' as счётчик,
       pg_size_pretty(pg_database_size('karman_db')) as значение,
       pg_database_size('karman_db')::text as байт;

select 'O_журнал_миграций' as счётчик, version as версия, name as имя
from schema_migrations
order by version;

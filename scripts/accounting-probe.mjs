/**
 * Read-only probe of MiniMax account accounting (KARMAN prompt #458).
 *
 * Prints ONLY aggregates: ids, cells, points, projects, moments. No tokens,
 * no passwords, no access/refresh tokens, no email addresses.
 *
 * Usage: node scripts/accounting-probe.mjs [--days 14]
 */

import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';

const ROOT = path.resolve(import.meta.dirname, '..');

/**
 * Настройки подключения к локальной БД.
 *
 * Из `.env.local` — строка подключения; иначе — ОПЦИИ из локального файла
 * учётных данных. Опциями, а не строкой: пароль в DSN-шаблоне выглядит как
 * секрет и попадает под сканер утечек (`postgres-uri-with-password`).
 */
function readDbConfig() {
  const envFile = path.join(ROOT, '.env.local');
  if (fs.existsSync(envFile)) {
    const text = fs.readFileSync(envFile, 'utf8');
    const match = text.split(/\r?\n/).find((line) => line.startsWith('DATABASE_URL='));
    if (match) {
      return {
        connectionString: match
          .slice('DATABASE_URL='.length)
          .trim()
          .replace(/^["']|["']$/g, ''),
      };
    }
  }
  const credFile = path.join(process.env.USERPROFILE ?? '', 'pg-local-credentials.json');
  if (fs.existsSync(credFile)) {
    const creds = JSON.parse(fs.readFileSync(credFile, 'utf8'));
    if (creds.password) {
      return {
        host: creds.host ?? '127.0.0.1',
        port: creds.port ?? 5432,
        user: 'karman',
        password: creds.password,
        database: 'karman',
      };
    }
  }
  const url = process.env.DATABASE_URL ?? '';
  return url ? { connectionString: url } : null;
}

const daysIndex = process.argv.indexOf('--days');
const DAYS = daysIndex > -1 ? Number(process.argv[daysIndex + 1]) : 14;

const config = readDbConfig();
if (!config) {
  console.error('Нет настроек подключения к БД — некуда идти.');
  process.exit(2);
}
// Хост в сообщение об ошибке — ок, секрет — нет.
const target = config.connectionString
  ? new URL(config.connectionString).host
  : `${config.host}:${config.port}`;
console.log(`Подключаюсь к ${target}`);

const pool = new Pool({ ...config, max: 2 });

/** Таблица может не быть в старой базе — тогда просто «нет данных». */
async function q(sql, params = []) {
  try {
    const res = await pool.query(sql, params);
    return res.rows;
  } catch (error) {
    return { error: error.message };
  }
}

const out = {};

out.ledgerRows = await q(
  `select count(*)::int as n, min(used_on) as first_day, max(used_on) as last_day
     from accounts_daily_bonus`,
);
out.usageRows = await q(
  `select count(*)::int as n, min(used_on) as first_day, max(used_on) as last_day
     from accounts_usage`,
);
out.accounts = await q(`select count(*)::int as n from accounts_account`);
out.auditIssues = await q(
  `select count(*)::int as n, min(at) as first_at, max(at) as last_at
     from secrets_audit where action = 'minimax_account_issued'`,
);

console.log('\n=== Объёмы таблиц ===');
console.log(JSON.stringify(out, null, 2));

// Раскладка леджера по дням: сколько клеток забрали мы, сколько потребитель, сколько отдали.
out.byDay = await q(
  `select used_on,
          count(*)::int as cells,
          count(*) filter (where claim_result = 1)::int as ours,
          count(*) filter (where claim_result <> 1)::int as theirs,
          coalesce(sum(points), 0)::int as points,
          count(*) filter (where handed_at is not null)::int as handed,
          coalesce(sum(handed_points), 0)::int as handed_points
     from accounts_daily_bonus
    group by used_on
    order by used_on desc
    limit $1`,
  [DAYS],
);

console.log('\n=== Леджер по дням (used_on = московская календарная дата) ===');
console.log('used_on | клеток | наших | чужих | очков | отдали | очков отдали');
for (const r of out.byDay ?? []) {
  console.log(
    `${r.used_on} | ${r.cells} | ${r.ours} | ${r.theirs} | ${r.points} | ${r.handed} | ${r.handed_points}`,
  );
}

// Журнал активаций по дням.
out.usageByDay = await q(
  `select used_on,
          count(*)::int as activations,
          coalesce(sum(tokens), 0)::int as tokens,
          count(*) filter (where source = 'owner')::int as owner_acts,
          count(*) filter (where source = 'api')::int as api_acts
     from accounts_usage
    group by used_on
    order by used_on desc
    limit $1`,
  [DAYS],
);

console.log('\n=== Журнал активаций по дням (used_on) ===');
console.log('used_on | активаций | очков | владелец | api');
for (const r of out.usageByDay ?? []) {
  console.log(`${r.used_on} | ${r.activations} | ${r.tokens} | ${r.owner_acts} | ${r.api_acts}`);
}

// Аудит выдач по суткам.
out.auditByDay = await q(
  `select (at at time zone 'Europe/Moscow')::date as day,
          count(*)::int as issued
     from secrets_audit
    where action = 'minimax_account_issued'
    group by 1
    order by 1 desc
    limit $1`,
  [DAYS],
);

console.log('\n=== Аудит выдач по московским датам ===');
console.log('день | выдач');
for (const r of out.auditByDay ?? []) {
  console.log(`${r.day} | ${r.issued}`);
}

// Сверка за один день: леджер vs журнал vs аудит.
out.cross = await q(
  `with ledger as (
     select (handed_at at time zone 'Europe/Moscow')::date as day,
            count(*)::int as cells,
            coalesce(sum(handed_points), 0)::int as points,
            count(distinct account_id)::int as accounts
       from accounts_daily_bonus
      where handed_at is not null
      group by 1
   ), usage as (
     select (created_at at time zone 'Europe/Moscow')::date as day,
            count(*)::int as acts,
            coalesce(sum(tokens), 0)::int as points
       from accounts_usage
      group by 1
   ), audit as (
     select (at at time zone 'Europe/Moscow')::date as day, count(*)::int as issued
       from secrets_audit where action = 'minimax_account_issued' group by 1
   ), days as (
     select day from ledger union select day from usage union select day from audit
   )
   select d.day,
          l.cells as ledger_cells, l.points as ledger_points, l.accounts as ledger_accounts,
          u.acts as usage_acts, u.points as usage_points,
          a.issued as audit_issued
     from days d
     left join ledger l on l.day = d.day
     left join usage  u on u.day = d.day
     left join audit  a on a.day = d.day
    order by d.day desc
    limit $1`,
  [DAYS],
);

console.log('\n=== Сверка за день: леджер / журнал / аудит ===');
console.log('день | леджер(клетки/очки/акк) | журнал(акт/очки) | аудит(выдач)');
for (const r of out.cross ?? []) {
  console.log(
    `${r.day} | ${r.ledger_cells ?? 0}/${r.ledger_points ?? 0}/${r.ledger_accounts ?? 0} | ` +
      `${r.usage_acts ?? 0}/${r.usage_points ?? 0} | ${r.audit_issued ?? 0}`,
  );
}

// Детализация выдач за последние дни: id аккаунта, клетка, очки, проект, момент.
out.details = await q(
  `select l.account_id, l.used_on, l.day_no as cell, l.points, l.claim_result,
          l.handed_at, l.handed_points, l.handed_to_project_id,
          p.name as project_name, a.title
     from accounts_daily_bonus l
     left join accounts_project p on p.id = l.handed_to_project_id
     left join accounts_account a on a.id = l.account_id
    where l.handed_at is not null
    order by l.handed_at desc
    limit $1`,
  [DAYS * 40],
);

console.log('\n=== Выдачи по леджеру (id | клетка | очки | проект | момент | заголовок) ===');
for (const r of out.details ?? []) {
  console.log(
    `#${r.account_id} | кл.${r.cell ?? '-'} | ${r.handed_points ?? '-'} очк. | ` +
      `${r.project_name ?? '(без комнаты)'} | ${r.handed_at ?? '-'} | ${r.title ?? ''}`,
  );
}

// Клетки, забранные потребителем (claim_result <> 1) — «расход мимо нас».
out.theirs = await q(
  `select l.account_id, l.used_on, l.day_no as cell, l.points, l.claimed_at,
          prev.points as prev_points, prev.handed_points as prev_handed_points,
          prev.handed_at as prev_handed_at
     from accounts_daily_bonus l
     left join lateral (
       select p2.points, p2.handed_points, p2.handed_at
         from accounts_daily_bonus p2
        where p2.account_id = l.account_id
          and p2.claimed_at < l.claimed_at
        order by p2.claimed_at desc
        limit 1
     ) prev on true
    where l.claim_result <> 1
    order by l.claimed_at desc
    limit $1`,
  [DAYS * 40],
);

console.log('\n=== Клетки, забранные потребителем (id | кл. | очки клетки | прошлая клетка/очки | момент) ===');
for (const r of out.theirs ?? []) {
  console.log(
    `#${r.account_id} | кл.${r.cell ?? '-'} | ${r.points} | prev ${r.prev_points ?? '-'}/${r.prev_handed_points ?? '-'} | ${r.claimed_at}`,
  );
}

await pool.end();

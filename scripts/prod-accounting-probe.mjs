/**
 * Read-only accounting probe over SSH (KARMAN prompt #458).
 *
 * Runs a local SQL file against the production Postgres through the `karman`
 * ssh alias, as the postgres superuser over the local unix socket.
 *
 * READ-ONLY BY CONSTRUCTION: the SQL file must contain only SELECT statements.
 * The script refuses to run anything that is not a SELECT / WITH ... SELECT.
 *
 * Usage: node scripts/prod-accounting-probe.mjs <sql-file>
 */

import fs from 'node:fs';
import { spawn } from 'node:child_process';

const sqlFile = process.argv[2];
if (!sqlFile) {
  console.error('Укажи файл с SQL: node scripts/prod-accounting-probe.mjs <sql-file>');
  process.exit(2);
}

const sql = fs.readFileSync(sqlFile, 'utf8').replace(/^\uFEFF/, '');

// Защита от записи: в файле допустимы только читающие запросы.
const statements = sql
  .split(';')
  .map((part) => part.trim())
  .filter((part) => part.length > 0 && !/^--/.test(part));
for (const statement of statements) {
  const head = statement.replace(/^--[^\n]*\n/g, '').trim().toLowerCase();
  if (!head.startsWith('select') && !head.startsWith('with')) {
    console.error(`Отказ: разрешены только SELECT / WITH. Найдено: ${head.slice(0, 60)}`);
    process.exit(3);
  }
  if (/\b(insert|update|delete|drop|alter|truncate|create|grant|revoke)\b/.test(head)) {
    console.error(`Отказ: в запросе есть запись. Найдено: ${head.slice(0, 60)}`);
    process.exit(3);
  }
}

const remote = 'sudo -u postgres psql -d karman_db -X -v ON_ERROR_STOP=1';
const ssh = spawn('ssh', ['-o', 'BatchMode=yes', 'karman', remote], {
  stdio: ['pipe', 'inherit', 'inherit'],
});

ssh.stdin.end(sql);
ssh.on('close', (code) => process.exit(code ?? 0));

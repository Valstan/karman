import { configDefaults, defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
      // R1: `server-only` резолвится только резолвером Next; в vitest гаснет
      // в пустой стаб (сервисы несут его маркером «только сервер»).
      'server-only': path.resolve(__dirname, 'lib/db/server-only-stub.ts'),
    },
  },
  test: {
    environment: 'node',
    // Ревизия гейтов #104 (2026-08-03): было `lib/**/*.test.ts` — тест, положенный
    // в app/ или components/, а равно `.test.tsx` внутри lib/, молча НЕ запускался,
    // и гейт при этом оставался зелёным (проверено заведомо падающими тестами).
    // Ищем по всему репозиторию; исключаем сборочные артефакты, иначе в прогон
    // попадают копии тестов из .next/standalone.
    include: ['**/*.test.{ts,tsx}'],
    // Каталоги вне git — вне гейта (то же правило, что в `eslint.config.mjs` и
    // `tsconfig.json`; сверяет гейт `lib/security/gate-scope.test.ts`).
    // Черновики агента (`tmp/`, `.agents/`) под `.test.ts` подхватывались прогоном
    // и роняли его падением без единого кейса — то есть гейт врал о состоянии кода.
    exclude: [
      // Умолчания vitest возвращаем ЯВНО: задав `exclude` целиком, мы стираем их
      // вместе с правилом на каталог `.git` — а там лежат черновики агента. Находка
      // 08.12: черновик `*.test.ts` в `.git/` подхватывался прогоном и ронял его
      // «No test suite found» — без единого кейса.
      ...configDefaults.exclude,
      'node_modules/**',
      '.next/**',
      'releases/**',
      'frontend/dist/**',
      'frontend_dist/**',
      'out/**',
      'logs/**',
      'backups/**',
      'media/**',
      'ssl/**',
      '.agents/**',
      '.codex/**',
      '.gemini/**',
      '.idea/**',
      '.vscode/**',
      '.cursor-server/**',
      'tmp/**',
      '.git/**',
    ],
    // Потолки гейта (решение владельца 05.11). pglite поднимает всю схему заново на
    // каждый тест (`lib/db/test-db.ts`): холодный бут 10–25 с. Дефолты vitest — 10 с
    // на хук и 5 с на тест — из-за них гейт ронялся по таймауту на машине владельца
    // (4 ГБ RAM, ~1.8 ГБ свободно при открытом IDE): падали ПЕРВЫЕ тесты файлов,
    // включая `services/secrets.test.ts`, которых правка «Минимакс» не касалась.
    // Чистое дерево `main` в отдельном worktree падало ТОЧНО ТАК ЖЕ (04.11) — это
    // свойство машины, а не регрессия кода; в CI (2 vCPU, без IDE) гейт зелёный.
    // Второй путь (своя БД на файл вместо своей на тест) применён в новом гейте
    // `lib/accounts/contract.test.ts` — он снимает таймаут точечно; потолки снимают
    // его для гейта целиком.
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});

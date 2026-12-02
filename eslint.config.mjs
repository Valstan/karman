import next from 'eslint-config-next';
import { globalIgnores } from 'eslint/config';

// eslint-config-next 16 экспортирует нативный flat-config (next/core-web-vitals +
// typescript-парсер + global ignores .next/out/build/next-env.d.ts уже внутри).
// FlatCompat не нужен (несовместим с ESLint 10).
const eslintConfig = [...next];

/**
 * Каталоги вне git — вне гейта.
 *
 * Всё, что перечислено в `.gitignore`, по определению не может попасть в репозиторий:
 * там черновики агента (`tmp/`, `.agents/`), кэши инструментов и рантайм-данные.
 * Но `eslint .` обходит файловую систему, а не индекс git, — и потому подхватывал
 * чужой черновик: `tmp/stress-family.mjs` ронял `npm run lint` красным, хотя к
 * проекту отношения не имеет (находка #557 §2.6).
 *
 * Правило: гейт смотрит на то, что в git, и не на то, что рядом с git.
 * Тот же список — в `tsconfig.json` (exclude) и `vitest.config.ts` (exclude);
 * сверяет их гейт `lib/security/gate-scope.test.ts`.
 */
const GITIGNORED_DIRS = [
  'node_modules/**',
  'frontend/dist/**',
  'frontend_dist/**',
  '.next/**',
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
];

const config = [globalIgnores(GITIGNORED_DIRS), ...eslintConfig];

export default config;

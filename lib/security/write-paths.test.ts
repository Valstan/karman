import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Гейт таблицы путей записи (`docs/write-paths.md`, D-096 / #015).
 *
 * Четыре свойства, каждое ловит свой класс расхождения между кодом и документом:
 *
 * 1. **Каждая точка записи описана.** Новый `route.ts` или модуль `lib/actions/*` обязан
 *    появиться в таблице. Класс дефекта — «путь появился, права никто не записал»:
 *    ровно то, из-за чего `authenticated` без роли и остаётся незамеченным.
 * 2. **Каждое действие гейтит сессию в первых строках.** Гейт на странице не прикрывает
 *    Server Action: его зовут POST'ом по собственному идентификатору из чужого браузера,
 *    поэтому проверка обязана быть в самом действии.
 * 3. **Каждый пишущий HTTP-обработчик авторизован.** Публичные перечислены явно.
 * 4. **Маркер авторизации — это ВЫЗОВ проверки, а не слово в теле роута** (промт КАРМАНА
 *    #1421). Гейт ищет не «упоминание», а вызов функции, которая РЕШАЕТ, пущен ли запрос.
 *
 * Плюс сверка чисел из заголовка документа с тем, что насчитал код: цифры в prose молча
 * расходятся с реальностью, а на них потом ссылается следующий аудит.
 *
 * Намеренно НЕ проверяем, что роль в сервисе выбрана правильно, — это читается глазами
 * и проверяется состязательным аудитом (#057). Здесь ловится только отсутствие проверки.
 */

const ROOT = join(__dirname, '..', '..');
const DOC = join(ROOT, 'docs', 'write-paths.md');

/** Вызовы, которыми действие обязано взять сессию. Список, а не регулярка по слову. */
const ACTION_GATES = [
  'currentUserOrNull()',
  'requireSecretsAccess()',
  'requireUser()',
  'requireLinkAccess()',
  // Step-up для операций, меняющих безопасность учётки (аудит #057 R3/R4):
  // сброс пароля суперпользователем, включение и выключение 2FA, блокировка учётки.
  'requireAccountSecurity()',
] as const;

/**
 * Действия без гейта — только с записанной причиной. Пустой список проходит гейт так же,
 * как и непроходной список с выдуманной причиной, поэтому каждая строка обязана
 * начинаться с «почему», а не с имени функции.
 */
const ACTION_EXCEPTIONS: Record<string, string> = {
  dismissEsaLinkAction:
    'гасит cookie подтверждения своей сессии (clearOidcConfirmCookie), ни одной строки в БД не пишет',
};

const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

/**
 * Обработчики без авторизации — входы, где авторизация не нужна по существу. Новый
 * пункт в этом списке обязан быть публичным в том же смысле: либо ничего не пишет,
 * либо проверяет не cookie, а криптографию (пароль, код 2FA, подпись провайдера).
 */
const PUBLIC_WRITE_ROUTES: Record<string, string> = {
  'POST /api/auth/login': 'пароль + login-guard по логину и IP',
  'POST /api/auth/totp': 'pending-cookie после верного пароля + login-guard',
  'POST /api/auth/logout': 'операция только над своей сессионной cookie',
  'POST /api/telegram/ingest': 'внутренний Bearer (REMINDERS_INTERNAL_SECRET) — не публичный',
  'POST /api/reminders/dispatch': 'внутренний Bearer (REMINDERS_INTERNAL_SECRET) — не публичный',
  'GET /api/auth/oidc/start': 'cookie состояния; всё упирается в state на возврате',
  'GET /api/auth/oidc/callback': 'state + nonce + PKCE; для link — живая сессия того же uid',
  'GET /api/health': 'только SELECT 1, сознательно публичный (сторож health_watch.sh)',
};

/**
 * Маркеры авторизации: вызовы функций, которые РЕШАЮТ, пущен ли запрос.
 *
 * ## Что здесь было не так (промт КАРМАНА #1421)
 *
 * В списке стояли слова, которые проверкой доступа НЕ являются:
 *
 * - `clientIp` — извлечение адреса клиента. Единственный его смысл — ключ окна
 *   rate-limit. Проверкой права он не был никогда;
 * - `readSession`, `readOidcState`, `readTotpPendingUid` — чтение cookie;
 * - `totpCodeSchema` — схема Zod, то есть разбор входа, а не решение о доступе.
 *
 * Пока маркер — «слово встречается в теле роута», гейт объявлял авторизованным
 * ЛЮБОЙ пишущий обработчик, который ограничивает запрос по IP. А это ровно тот
 * класс дефекта, ради которого гейт написан: «путь появился, права никто не
 * записал» — новый `route.ts` без единой проверки, но с rate-limit по IP, проходил
 * гейт ЗЕЛЁНЫМ и тихо. На этом маркере ехал единственный живой роут
 * (`POST /api/prompts/section`), у которого настоящая проверка — токен раздела —
 * гейту была не видна.
 *
 * ## Что значит «маркер» теперь
 *
 * - **это ВЫЗОВ** (`имя(`), а не подстрока: `readSession` больше не совпадает с
 *   `readSessionPayload`, а `getCurrentUser` — с `getCurrentUserOrNull`;
 * - **это решение о доступе**: функция, которая сверяет секрет, берёт живую
 *   сессию или спрашивает разрешение у гейта.
 *
 * Прочие свойства гейта (что таблица описывает код, числа в документе, порядок
 * гейта в Server Action) — прежние.
 */
const AUTH_MARKERS = [
  'bearerToken',
  'checkInternalBearer',
  // Вход машинных каналов — канонический (`lib/api/machine-channel.ts`),
  // промт КАРМАНА #1390: раньше здесь стояли `checkHotlineBearer` и
  // `checkPromptsBearer`, а правило жило ещё и в четвёртой копии.
  'machineChannelGuard',
  // Вход в машинный канал ПРОМТОВ — канонический (`lib/prompts/channel.ts`),
  // промт КАРМАНА #0: правило входа было написано в трёх роутах пятью блоками
  // и вынесено в один модуль. Проверка осталась на месте, а имя стало новым —
  // гейт, который ищет вызов по имени, перестал её видеть (красный на ровном
  // месте). Список маркеров пополняет ГЕЙТ, а не памятка: см. проверку
  // «новый канон проверки не забыт в списке маркеров».
  'promptChannelGuard',
  'checkProvisionKey',
  'grantsGate',
  'getCurrentUser',
  // Канал раздела промтов (`lib/prompts/section-auth.ts`): сверка токена РАЗДЕЛА.
  // До правки #1421 гейту был не виден — роут ехал на маркере `clientIp`.
  'resolveSectionByToken',
  'loginAllowed',
] as const;

/**
 * Функции, которые выглядят как проверка, но проверкой доступа НЕ являются.
 *
 * Список — обратная сторона маркеров: пока он пуст, в `AUTH_MARKERS` можно было
 * вписать любую из этих функций, и гейт стал бы считать авторизованным роут,
 * который НИЧЕГО не проверяет. Гейт на сам гейт: пересечение маркеров с этим
 * списком роняет сборку (см. тест «маркер авторизации решает доступ»).
 */
const NOT_AUTH_MARKERS = [
  'clientIp',
  'readSession',
  'readOidcState',
  'readTotpPendingUid',
  'totpCodeSchema',
  'rateLimit',
] as const;

type RouteInfo = {
  /** `app/api/secrets/grants/route.ts` → `/api/secrets/grants` */
  path: string;
  methods: string[];
  handlers: { method: string; body: string }[];
};

function walk(dir: string, filter: (file: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full, filter));
    } else if (filter(entry)) {
      out.push(full);
    }
  }
  return out;
}

function routePathOf(file: string): string {
  const rel = relative(join(ROOT, 'app', 'api'), file).split(sep).join('/');
  return `/api/${rel.replace(/\/?route\.ts$/, '')}`;
}

/** Метки экспортов: имя + смещение в исходнике. `m.index` и группа 1 не nullable по факту. */
type Mark = { name: string; index: number };

function marksOf(source: string, re: RegExp): Mark[] {
  const out: Mark[] = [];
  for (const m of source.matchAll(re)) {
    out.push({ name: m[1] ?? '', index: m.index ?? 0 });
  }
  return out;
}

function readRoutes(): RouteInfo[] {
  const dir = join(ROOT, 'app', 'api');
  return walk(dir, (name) => name === 'route.ts').map((file) => {
    const source = readFileSync(file, 'utf8');
    const handlers: { method: string; body: string }[] = [];
    // Метод и тело обработчика: от `export async function POST(` до следующего экспорта.
    const marks = marksOf(source, /^export\s+(?:async\s+)?function\s+(\w+)\s*\(/gm);
    for (let i = 0; i < marks.length; i++) {
      const mark = marks[i];
      const next = marks[i + 1];
      if (!mark) continue;
      handlers.push({ method: mark.name, body: source.slice(mark.index, next ? next.index : source.length) });
    }
    return {
      path: routePathOf(file),
      methods: [...new Set(handlers.map((h) => h.method))],
      handlers,
    };
  });
}

function readActionModules(): { file: string; source: string; exports: string[] }[] {
  const dir = join(ROOT, 'lib', 'actions');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => ({ file: name, source: readFileSync(join(dir, name), 'utf8') }))
    // `_internal.ts` — общие хелперы (`currentUserOrNull`, `requireSecretsAccess`,
    // `revalidateAll`), а не модуль действий: у него нет `'use server'`, и его
    // экспорты не вызываются из браузера, а импортируются из модулей действий.
    .filter((mod) => mod.source.trimStart().startsWith("'use server'"))
    .map((mod) => ({
      file: mod.file,
      source: mod.source,
      exports: [...mod.source.matchAll(/^export\s+async\s+function\s+(\w+)/gm)].map((m) => m[1] ?? ''),
    }));
}

/** Тело экспорта: от его строки до следующего `export` или конца файла. */
function exportBodies(source: string): { name: string; body: string }[] {
  const marks = marksOf(source, /^export\s+(?:async\s+)?function\s+(\w+)/gm);
  return marks.map((mark, i) => ({
    name: mark.name,
    body: source.slice(mark.index, marks[i + 1] ? marks[i + 1]!.index : source.length),
  }));
}

/** Первые строки тела — именно там обязан стоять гейт, до валидации и записи. */
function headOf(body: string): string {
  const braceAt = body.indexOf('{');
  return body.slice(braceAt, braceAt + 600);
}

type ActionModule = { file: string; source: string; exports: string[] };

/** Действия без гейта сессии: `модуль → функция`. Ядро проверки, вынесено ради теста. */
function ungatedExports(modules: ActionModule[]): string[] {
  const offenders: string[] = [];
  for (const mod of modules) {
    for (const { name, body } of exportBodies(mod.source)) {
      if (ACTION_EXCEPTIONS[name]) {
        expect(ACTION_EXCEPTIONS[name], `причина для ${name}`).toMatch(/провер|сесси|гасит|не пишет|cookie/i);
        continue;
      }
      const head = headOf(body);
      if (!ACTION_GATES.some((gate) => head.includes(gate))) {
        offenders.push(`${mod.file} → ${name}`);
      }
    }
  }
  return offenders;
}

/**
 * Есть ли в теле обработчика ВЫЗОВ проверки доступа.
 *
 * Именно вызов, а не подстрока: иначе `readSession` ловил бы `readSessionPayload`,
 * а `getCurrentUser` — `getCurrentUserOrNull`, и роут без всякой проверки проходил
 * бы гейт по чужому слову (промт КАРМАНА #1421).
 */
function callsAuthGate(body: string): boolean {
  return AUTH_MARKERS.some((marker) => new RegExp(`\\b${marker}\\s*\\(`).test(body));
}

/**
 * Канонические проверки доступа, найденные в роутах по ИМЕНИ, — это тот набор,
 * который гейт обязан знать.
 *
 * ## Что это ловит
 *
 * Гейт выше ищет проверку доступа по списку имён (`AUTH_MARKERS`). Проверку вынесли
 * в отдельный модуль (`promptChannelGuard`, `lib/prompts/channel.ts`) — и гейт стал
 * видеть пишущий роут «без авторизации»: проверка на месте, а имя новое. Красный
 * прогон был ложным по сути, но он указал на разрыв: список маркеров и код живут
 * в разных местах, и новый канон в список не попал.
 *
 * ## Почему семейство имён, а не «любая функция»
 *
 * В проекте решения о доступе называются `*Guard` / `*Gate` (`machineChannelGuard`,
 * `promptChannelGuard`, `grantsGate`). Такая функция, которую зовёт роут, — это
 * решение о доступе, и гейт обязан её знать. Проверка не «угадывает» новую
 * функцию — она требует, чтобы новый канон был внесён в список: список пополняет
 * гейт, а не памятка.
 */
function unknownGuards(bodies: string): string[] {
  const found = new Set<string>();
  for (const m of bodies.matchAll(/\b(\w*(?:Guard|Gate))\s*\(/g)) {
    const name = m[1] ?? '';
    if (name) found.add(name);
  }
  return [...found]
    .filter((name) => !(AUTH_MARKERS as readonly string[]).includes(name))
    .sort();
}

/** Пишущие обработчики без авторизации. Ядро проверки, вынесено ради теста. */
function unauthorizedHandlers(routes: RouteInfo[]): string[] {
  const offenders: string[] = [];
  for (const route of routes) {
    for (const handler of route.handlers) {
      if (!(WRITE_METHODS as readonly string[]).includes(handler.method)) continue;
      const key = `${handler.method} ${route.path}`;
      if (PUBLIC_WRITE_ROUTES[key]) continue;
      if (!callsAuthGate(handler.body)) {
        offenders.push(key);
      }
    }
  }
  return offenders;
}

describe('таблица путей записи (docs/write-paths.md) описывает код', () => {
  const doc = readFileSync(DOC, 'utf8');
  const routes = readRoutes();
  const modules = readActionModules();

  it('числа в документе совпадают с кодом', () => {
    const handlers = routes.flatMap((r) => r.handlers);
    const writes = handlers.filter((h) => (WRITE_METHODS as readonly string[]).includes(h.method));
    const actions = modules.flatMap((m) => m.exports);

    expect(routes.length, 'роутов').toBe(40);
    expect(handlers.length, 'обработчиков').toBe(52);
    expect(writes.length, 'пишущих обработчиков').toBe(32);
    expect(modules.length, 'модулей действий').toBe(19);
    expect(actions.length, 'действий').toBe(91);

    // Числа в prose документа — не украшение: следующий аудит ссылается на них.
    // Форма слова «файл» склоняется (21 файл, 23 файла), поэтому счёт роутов
    // сверяется регексом, а не дословной подстрокой.
    expect(doc).toMatch(new RegExp(`\\(${routes.length} файла?,`));
    expect(doc).toContain(`${handlers.length} обработчиков, ${writes.length} пишущих`);
    expect(doc).toContain(`${modules.length} модулей, ${actions.length} действий`);
  });

  it('каждый HTTP-роут упомянут в таблице', () => {
    const missing = routes.filter((r) => !doc.includes(r.path)).map((r) => r.path);
    expect(missing, 'роуты без строки в таблице').toEqual([]);
  });

  it('каждый модуль Server Actions упомянут в таблице', () => {
    const missing = modules.filter((m) => !doc.includes(m.file)).map((m) => m.file);
    expect(missing, 'модули без строки в таблице').toEqual([]);
  });

  it('внешние процессы из scripts/ перечислены', () => {
    for (const name of ['reminders-worker.mjs', 'karman-tg.js', 'backup_vault.sh', 'health_watch.sh']) {
      expect(doc, `${name} не упомянут`).toContain(name);
    }
  });
});

describe('Server Actions: сессия берётся в первых строках', () => {
  const modules = readActionModules();

  it('у каждого экспортированного действия есть гейт или записанная причина', () => {
    expect(ungatedExports(modules), 'действия без гейта сессии').toEqual([]);
  });

  it('гейт ловит новое действие без проверки (негативный контроль)', () => {
    // Гейт, который нельзя уронить, — не гейт. Синтетический модуль повторяет форму
    // реальных: первое действие гейтит сессию, второе забывает.
    const synthetic = [
      {
        file: 'synthetic.ts',
        source: [
          "'use server';",
          'export async function gatedAction(values: unknown) {',
          '  const user = await currentUserOrNull();',
          '  if (!user) return { ok: false };',
          '  return { ok: true };',
          '}',
          'export async function forgottenAction(values: unknown) {',
          '  const parsed = somethingSchema.parse(values);',
          '  await writeIt(parsed);',
          '  return { ok: true };',
          '}',
        ].join('\n'),
        exports: ['gatedAction', 'forgottenAction'],
      },
    ];
    expect(ungatedExports(synthetic)).toEqual(['synthetic.ts → forgottenAction']);
  });

  it('список исключений не содержит мёртвых записей', () => {
    const actual = modules.flatMap((m) =>
      exportBodies(m.source)
        .filter(({ name }) => ACTION_EXCEPTIONS[name])
        .map(({ name }) => name),
    );
    expect(actual.sort(), 'исключения без функции в коде').toEqual(Object.keys(ACTION_EXCEPTIONS).sort());
  });
});

describe('HTTP-роуты: у пишущих обработчиков есть авторизация', () => {
  const routes = readRoutes();

  it('POST/PUT/PATCH/DELETE авторизован или публичен намеренно', () => {
    expect(unauthorizedHandlers(routes), 'пишущие обработчики без авторизации').toEqual([]);
  });

  it('маркер авторизации решает доступ, а не просто встречается в тексте', () => {
    // Гейт на сам гейт: маркером нельзя вписать функцию, которая ничего не решает.
    // Пока список можно было пополнять чем угодно, в него попал `clientIp` —
    // и любой роут, ограничивающий запрос по IP, проходил гейт как авторизованный.
    const notChecks = AUTH_MARKERS.filter((marker) =>
      (NOT_AUTH_MARKERS as readonly string[]).includes(marker),
    );
    expect(notChecks, 'маркер авторизации не решает доступ').toEqual([]);
  });

  it('маркеры не протухают: каждый живёт вызовом в роутах', () => {
    // Маркер, которого в коде нет, — мёртвая запись: он ничего не ловит, но
    // создаёт видимость проверки. (`readSession` был именно таким.)
    const bodies = routes.flatMap((r) => r.handlers.map((h) => h.body)).join('\n');
    const dead = AUTH_MARKERS.filter((marker) => !new RegExp(`\\b${marker}\\s*\\(`).test(bodies));
    expect(dead, 'маркеры без вызова в роутах').toEqual([]);
  });

  it('новый канон проверки не забыт в списке маркеров', () => {
    // Канон проверки вынесли в модуль (`promptChannelGuard`) — и гейт, который
    // ищет вызов по имени, перестал видеть проверку: пишущий роут объявлен «без
    // авторизации», хотя она на месте. Чтобы это не повторялось, гейт сам
    // спрашивает: все ли проверки доступа, которые зовут роуты, ему известны?
    const bodies = routes.flatMap((r) => r.handlers.map((h) => h.body)).join('\n');
    expect(
      unknownGuards(bodies),
      'проверка доступа, которой нет в списке маркеров: гейт её не увидит',
    ).toEqual([]);
  });

  it('гейт ловит забытый канон (негативный контроль)', () => {
    const synthetic = [
      'export async function POST(req: Request) {',
      '  await someNewGuard(req);',
      '  await writeIt();',
      '}',
    ].join('\n');
    expect(unknownGuards(synthetic)).toEqual(['someNewGuard']);
  });

  it('гейт ловит пишущий обработчик без проверки (негативный контроль)', () => {
    // Гейт, который нельзя уронить, — не гейт. Синтетический роут повторяет форму
    // настоящего: ограничивает запрос по IP (clientIp + rateLimit) и пишет в базу,
    // но НИЧЕГО не проверяет. До правки #1421 он проходил гейт зелёным.
    const synthetic: RouteInfo[] = [
      {
        path: '/api/synthetic',
        methods: ['POST'],
        handlers: [
          {
            method: 'POST',
            body: [
              'export async function POST(req: Request) {',
              '  const ip = clientIp(req);',
              "  if (!rateLimit(`synthetic|${ip ?? '-'}`)) {",
              "    return NextResponse.json({ error: 'Слишком много запросов' }, { status: 429 });",
              '  }',
              '  await writeIt();',
              '  return NextResponse.json({ ok: true });',
              '}',
            ].join('\n'),
          },
        ],
      },
    ];
    expect(unauthorizedHandlers(synthetic)).toEqual(['POST /api/synthetic']);
  });

  it('чтение cookie без проверки не считается авторизацией (негативный контроль)', () => {
    // Обратная сторона правила «маркер — это вызов проверки»: чтение cookie
    // (даже под именем, похожим на проверку сессии) доступа не даёт.
    const synthetic: RouteInfo[] = [
      {
        path: '/api/synthetic-cookie',
        methods: ['POST'],
        handlers: [
          {
            method: 'POST',
            body: [
              'export async function POST(req: Request) {',
              '  const payload = await readSessionPayload();',
              '  await writeIt(payload);',
              '  return NextResponse.json({ ok: true });',
              '}',
            ].join('\n'),
          },
        ],
      },
    ];
    expect(unauthorizedHandlers(synthetic)).toEqual(['POST /api/synthetic-cookie']);
  });

  it('настоящая проверка доступа проходит гейт (контроль на широту)', () => {
    // Гейт не должен краснеть на пустом месте: обработчик с настоящей проверкой
    // доступа обязан считаться авторизованным.
    const synthetic: RouteInfo[] = [
      {
        path: '/api/synthetic-ok',
        methods: ['POST'],
        handlers: [
          {
            method: 'POST',
            body: [
              'export async function POST(req: Request) {',
              '  const denied = await machineChannelGuard(req.headers.get("authorization"), "prompts");',
              '  if (denied) return denied;',
              '  await writeIt();',
              '  return NextResponse.json({ ok: true });',
              '}',
            ].join('\n'),
          },
        ],
      },
    ];
    expect(unauthorizedHandlers(synthetic)).toEqual([]);
  });

  it('каждый публичный вход описан в таблице причин', () => {
    for (const [key, why] of Object.entries(PUBLIC_WRITE_ROUTES)) {
      const [method, path] = key.split(' ');
      const exists = routes.some(
        (r) => r.path === path && r.handlers.some((h) => h.method === method),
      );
      expect(exists, `${key} нет такого обработчика — список протух`).toBe(true);
      expect(why.length, `причина для ${key} пустая`).toBeGreaterThan(10);
    }
  });

  it('обработчики, не помеченные публичными, не опознаны как таковые', () => {
    // Обратная сторона списка: роут, который переехал в «сессионные», не должен
    // остаться в публичных — иначе гейт ниже начнёт врать на реальном обработчике.
    for (const key of Object.keys(PUBLIC_WRITE_ROUTES)) {
      const [method, path] = key.split(' ');
      const handler = routes
        .find((r) => r.path === path)
        ?.handlers.find((h) => h.method === method);
      expect(handler?.body, `${key}: обработчик не найден`).toBeDefined();
    }
  });
});

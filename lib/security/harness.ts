import { execFileSync } from 'node:child_process';

/**
 * Общее место для гейтов-харнесса: «найти bash на этой машине» и «прогнать
 * харнесс» — ОДНО правило, а не копия в каждом гейте.
 *
 * ## Что было
 *
 * Правило «как найти bash» было написано **трижды**, байт в байт
 * (`lib/security/backup-upload.test.ts`, `lib/security/deploy-ssh-args.test.ts`,
 * `lib/security/prune-own-class.test.ts`), и **сам прогон харнесса** — тоже в трёх
 * копиях. Правка одной копии не трогала остальные: правило «как найти bash на этой
 * машине» разъезжалось молча, и читающий человек видел в трёх файлах одно и то же
 * написанное трижды — как три независимых решения, а не одно.
 *
 * ## Почему это не «просто стиль»
 *
 * Три копии правила — это три места, где может появиться новая копия. Список
 * кандидатов bash, способ запуска, разбор вывода — всё это может разъехаться, и
 * гейт, который зелёный на одной машине, окажется зелёным по причине, которой
 * никто не писал. В проекте это уже случилось с другой копией правила («найти
 * bash» на Windows: в Git Bash `ln -s` создаёт КОПИЮ, а не симлинк — обход
 * `prune_own_class.sh` на боевой машине отличается от локального).
 *
 * ## Где правило живёт
 *
 * Здесь — и гейт `lib/security/harness-one-place.test.ts` не даёт копии вернуться.
 */

/**
 * Ищем bash: CI — ubuntu-latest, локально на Windows — Git Bash.
 *
 * Порядок кандидатов: явный `BASH_PATH`, потом `bash` из PATH, потом известные
 * пути Git Bash. Кандидат проверяется живым запуском (`--version`), а не
 * существованием файла: нерабочий bash в PATH должен отсеяться, а не упасть
 * гейт с невнятным сообщением.
 */
export function findBash(): string | null {
  const candidates = [
    process.env.BASH_PATH,
    'bash',
    'C:/Program Files/Git/bin/bash.exe',
    'C:/Program Files/Git/usr/bin/bash.exe',
  ].filter((c): c is string => Boolean(c));
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // кандидат не подошёл — пробуем следующий
    }
  }
  return null;
}

/** Итог прогона харнесса: упал ли и что он вывел. */
export type HarnessRun = {
  /** Харнесс упал (ненулевой код возврата или исключение). */
  failed: boolean;
  /** Вывод харнесса: при успехе — stdout, при сбое — stdout + stderr. */
  out: string;
};

/**
 * Прогнать bash-харнесс и вернуть его вывод.
 *
 * `script` — путь к харнессу **относительно `cwd`** и в POSIX-виде (через `/`).
 * Абсолютный путь на Windows приезжает в bash с обратными слэшами, и bash
 * трактует их как экранирование: `D:\valstan\...` превращается в
 * `D:valstanREPOkarman...` → «No such file or directory». Относительный путь
 * одинаков на всех платформах, а сам харнесс находит свою папку по `dirname -- "$0"`.
 *
 * Провал НЕ бросается наружу: гейту нужен вывод харнесса, чтобы показать его в
 * сообщении об ошибке, а не «процесс упал».
 */
export function runHarness(script: string, cwd: string): HarnessRun {
  const bash = findBash();
  if (!bash) {
    return {
      failed: true,
      out:
        'для прогона харнесса нужен bash: в CI он есть (ubuntu-latest), локально на Windows — ' +
        'Git Bash (C:/Program Files/Git/bin/bash.exe)',
    };
  }
  try {
    const out = execFileSync(bash, [script], { cwd, encoding: 'utf8' });
    return { failed: false, out };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { failed: true, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

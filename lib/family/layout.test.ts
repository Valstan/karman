import { describe, expect, it } from 'vitest';
import { buildGraph, type TreePerson, type TreeRelation } from './kinship';
import { layoutTree, NODE_H, NODE_W } from './layout';

/**
 * Раскладка древа на плоскость (промт КАРМАНА #1123).
 *
 * ## Зачем этот файл
 *
 * Модуля `lib/family/layout.ts` не покрывал ни один тест, а в нём как раз жила
 * МЁРТВАЯ строка с формулой центрирования детей:
 *
 * ```ts
 * let cx = left + (w - (widths.get(u)! === own ? own : w)) / 2;   // мёртвая
 * const kidsW = ...;
 * cx = left + (w - kidsW) / 2;                                    // рабочая
 * ```
 *
 * Мёртвая строка вычислялась и сразу затиралась, а по виду читалась как
 * правило. Тест ниже — ПИН рабочего правила: он различает «дети по центру
 * родителей» (правильно) и «дети от левого края» (то, что дала бы мёртвая
 * строка, если бы её не затирали следующей строкой).
 *
 * **Честно о силе пина.** На СТАРОМ коде тест зелёный: мёртвая строка на
 * поведение не влияла, и ни один поведенческий тест не может её увидеть —
 * её значение просто не читается. Ловит тест другое: если при следующей
 * уборке удалят НЕ ТУ строку (живое правило оставят мёртвым двойником), ребёнок
 * встанет от левого края, и гейт покраснеет. Проверено: при удалённой живой
 * строке тест краснеет (`expected 86 to be 182`).
 */

/** Человек древа с заполненными по умолчанию полями. */
function person(id: number, sex: 'm' | 'f' | '' = '', isSelf = false): TreePerson {
  return {
    id,
    lastName: '',
    firstName: `Ч${id}`,
    middleName: '',
    maidenName: '',
    nickname: '',
    sex,
    born: '',
    birthPlace: '',
    died: '',
    deathPlace: '',
    residence: '',
    occupation: '',
    nationality: '',
    surnameMeaning: '',
    notes: '',
    holder: '',
    isSelf,
    sortOrder: id,
  };
}

/** Связь «родитель → ребёнок». */
function parentOf(parentId: number, childId: number): TreeRelation {
  return { id: parentId * 100 + childId, kind: 'parent', fromId: parentId, toId: childId, note: '' };
}

/** Связь «супруги». */
function spouses(a: number, b: number): TreeRelation {
  return { id: a * 100 + b, kind: 'spouse', fromId: a, toId: b, note: '' };
}

describe('раскладка древа', () => {
  it('ребёнок стоит по центру своих родителей, а не от левого края', () => {
    // Отец (1) + мать (2) — пара шириной 2*NODE_W + H_GAP; ребёнок (3) — один.
    // Ширина пары больше ширины ребёнка, поэтому «центрировать детей по своей
    // ширине» и «центрировать по ширине детей» дают разные координаты.
    const graph = buildGraph(
      [person(1, 'm', true), person(2, 'f'), person(3, 'm')],
      [parentOf(1, 3), parentOf(2, 3), spouses(1, 2)],
    );
    const layout = layoutTree(graph);

    const father = layout.nodes.find((n) => n.id === 1);
    const mother = layout.nodes.find((n) => n.id === 2);
    const child = layout.nodes.find((n) => n.id === 3);
    expect(father && mother && child, 'в раскладке должны быть все трое').toBeTruthy();

    // Муж слева, жена справа — так привычнее читать.
    expect(father!.x).toBe(0);
    expect(mother!.x).toBe(NODE_W + 20);

    // Центр пары — середина между центрами родителей.
    const coupleCenter = (father!.x + mother!.x + NODE_W) / 2;
    expect(child!.x + NODE_W / 2).toBe(coupleCenter);

    // Ребёнок — на поколение ниже родителей.
    expect(child!.gen).toBe(father!.gen + 1);
  });

  it('линия родителя идёт к ребёнку, а линия супругов — между супругами', () => {
    const graph = buildGraph(
      [person(1, 'm', true), person(2, 'f'), person(3, 'm')],
      [parentOf(1, 3), parentOf(2, 3), spouses(1, 2)],
    );
    const layout = layoutTree(graph);

    const spouseEdges = layout.edges.filter((e) => e.kind === 'spouse');
    const parentEdges = layout.edges.filter((e) => e.kind === 'parent');
    // Пара — одна линия между супругами, ребёнок — одна линия от пары.
    expect(spouseEdges.length).toBe(1);
    expect(parentEdges.length).toBe(1);

    // Линия родителя кончается в верхней точке ребёнка.
    const child = layout.nodes.find((n) => n.id === 3)!;
    const parentEdge = parentEdges[0]!;
    expect(parentEdge.y2).toBe(child.y);
    expect(parentEdge.x2).toBe(child.x + NODE_W / 2);
    // А начинается — снизу родителя.
    expect(parentEdge.y1).toBe(NODE_H / 2);
  });

  it('человек без связей всё равно попадает в раскладку', () => {
    const graph = buildGraph([person(7, 'm', true)], []);
    const layout = layoutTree(graph);
    expect(layout.nodes.map((n) => n.id)).toEqual([7]);
    expect(layout.width).toBe(NODE_W);
    expect(layout.height).toBe(NODE_H);
  });
});

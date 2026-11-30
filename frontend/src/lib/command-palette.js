export const PALETTE_LIMIT = 60;

/** нижний регистр, «ё» → «е»: поиск не зависит от регистра и набора «е/ё» */
export function normalizeQuery(value) {
  return String(value ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

// символы, после которых начинается новое слово: совпадение с них считаем сильнее
const BOUNDARY = /[\s\-–—_/.,:;()[\]«»"']/;

/**
 * Совпадение одного слова запроса с текстом: null — не подходит, число — чем больше, тем лучше.
 * Точное равенство > начало строки > начало слова > любое вхождение > подпоследовательность.
 */
export function scoreText(text, token) {
  if (!token) return 0;
  const haystack = normalizeQuery(text);
  if (!haystack) return null;
  if (haystack === token) return 100;
  if (haystack.startsWith(token)) return 72;
  const at = haystack.indexOf(token);
  if (at > 0) return BOUNDARY.test(haystack[at - 1]) ? 56 : 34;
  // «мвлн» находит «Моя волна»: буквы идут по порядку, но с пропусками
  let cursor = 0;
  for (const char of haystack) {
    if (char === token[cursor]) cursor += 1;
    if (cursor === token.length) return 16;
  }
  return null;
}

// заголовок весит больше ключевых слов, ключевые слова — больше названия группы
const WEIGHT_TITLE = 3;
const WEIGHT_KEYWORD = 2;
const WEIGHT_GROUP = 1;

/** Лучшее совпадение слова: заголовок весит больше ключевых слов, группа — меньше. */
function bestScore(entry, token) {
  const title = scoreText(entry.title, token);
  let best = title === null ? null : title * WEIGHT_TITLE;
  const consider = (score, weight) => {
    if (score !== null && (best === null || score * weight > best)) best = score * weight;
  };
  for (const keyword of entry.keywords || []) consider(scoreText(keyword, token), WEIGHT_KEYWORD);
  consider(scoreText(entry.group, token), WEIGHT_GROUP);
  return best;
}

/** Оценка записи по всем словам запроса: каждое слово обязано найтись, иначе null. */
export function scoreEntry(entry, tokens) {
  let total = 0;
  for (const token of tokens) {
    const score = bestScore(entry, token);
    if (score === null) return null;
    total += score;
  }
  return total;
}

const titleLength = (entry) => String(entry?.title ?? '').length;

/**
 * Отфильтрованные и отсортированные записи: сначала лучшие совпадения,
 * при равенстве — более короткий заголовок, затем исходный порядок.
 */
export function rankEntries(entries, query, limit = PALETTE_LIMIT) {
  const list = Array.isArray(entries) ? entries : [];
  const tokens = normalizeQuery(query).split(' ').filter(Boolean);
  if (!tokens.length) return list.slice(0, limit);
  const hits = [];
  list.forEach((entry, order) => {
    const score = scoreEntry(entry, tokens);
    if (score !== null) hits.push({ entry, score, order });
  });
  hits.sort((a, b) => b.score - a.score || titleLength(a.entry) - titleLength(b.entry) || a.order - b.order);
  return hits.slice(0, limit).map((hit) => hit.entry);
}

/**
 * Блоки списка: записи с одинаковым group собираются под общий заголовок в порядке
 * первого появления.
 *
 * flat — режим без заголовков: поиск и открытое подменю. В нём же отбрасываются
 * записи с `submenu`: искать надо конкретные варианты, а не строку-контейнер.
 */
export function buildSections(entries, { flat = false } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  if (flat) return [{ label: null, items: list.filter((entry) => entry && !entry.submenu) }];
  const order = [];
  const byLabel = new Map();
  for (const entry of list) {
    // Содержимое подменю живёт только внутри него; сама строка-контейнер остаётся.
    if (!entry || entry.parent) continue;
    const label = entry.group || 'Прочее';
    if (!byLabel.has(label)) {
      byLabel.set(label, []);
      order.push(label);
    }
    byLabel.get(label).push(entry);
  }
  return order.map((label) => ({ label, items: byLabel.get(label) }));
}

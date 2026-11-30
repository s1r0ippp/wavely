const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');

const palette = readFile(path.join(__dirname, 'command-palette.js'), 'utf8')
  .then((source) => import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`));

const entry = (title, extra = {}) => ({
  id: title.toLowerCase(), title, group: 'Действия', keywords: [], run() {}, ...extra,
});

test('normalizeQuery lowercases, folds ё, collapses whitespace', async () => {
  const { normalizeQuery } = await palette;
  assert.equal(normalizeQuery('  СЛЕДУЮЩИЙ   Трек '), 'следующий трек');
  assert.equal(normalizeQuery('Тёмный эмбиент'), 'темный эмбиент');
  assert.equal(normalizeQuery(null), '');
  assert.equal(normalizeQuery(undefined), '');
  assert.equal(normalizeQuery(42), '42');
});

test('scoreText ranks exact over prefix over word start over substring over subsequence', async () => {
  const { scoreText } = await palette;
  const exact = scoreText('Повтор', 'повтор');
  const prefix = scoreText('Повтор трека', 'повтор');
  const word = scoreText('Режим повтор', 'повтор');
  const inside = scoreText('Переповтор', 'повтор');
  const spread = scoreText('Моя волна', 'мвлн');
  assert.ok(exact > prefix && prefix > word && word > inside && inside > spread);
  assert.equal(scoreText('Повтор', 'настройки'), null);
  assert.equal(scoreText('', 'повтор'), null);
});

test('scoreEntry requires every token to match and sums their weights', async () => {
  const { scoreEntry } = await palette;
  const item = entry('Таймер сна · 30 мин', { keywords: ['sleep', 'сон'] });
  assert.ok(scoreEntry(item, ['таймер']) > 0);
  assert.ok(scoreEntry(item, ['сон']) > 0);
  assert.ok(scoreEntry(item, ['таймер', '30']) > scoreEntry(item, ['таймер']));
  assert.equal(scoreEntry(item, ['таймер', 'zzz']), null);
});

test('title outweighs keywords, keywords outweigh the group label', async () => {
  const { scoreEntry } = await palette;
  const byTitle = entry('Перемешать', { group: 'Действия', keywords: [] });
  const byKeyword = entry('Что-то другое', { group: 'Действия', keywords: ['перемешать'] });
  const byGroup = entry('Что-то другое', { group: 'Перемешать', keywords: [] });
  const scores = [byTitle, byKeyword, byGroup].map((item) => scoreEntry(item, ['перемешать']));
  assert.ok(scores[0] > scores[1] && scores[1] > scores[2]);
});

test('rankEntries keeps original order for an empty query and honours the limit', async () => {
  const { rankEntries, PALETTE_LIMIT } = await palette;
  const items = [entry('Раз'), entry('Два'), entry('Три')];
  assert.deepEqual(rankEntries(items, '').map((i) => i.title), ['Раз', 'Два', 'Три']);
  assert.deepEqual(rankEntries(items, '   ').map((i) => i.title), ['Раз', 'Два', 'Три']);
  assert.equal(rankEntries(items, '', 2).length, 2);
  assert.equal(rankEntries(Array.from({ length: 100 }, (_, i) => entry(`Трек ${i}`)), '').length, PALETTE_LIMIT);
});

test('rankEntries sorts by score, then by shorter title, then by original order', async () => {
  const { rankEntries } = await palette;
  const items = [
    entry('Список повторный'),          // слово внутри — слабее
    entry('Повтор'),                    // точное совпадение
    entry('Повтор трека'),              // префикс, длиннее точного
    entry('Повтор все'),                // префикс, короче «Повтор трека»
  ];
  assert.deepEqual(rankEntries(items, 'повтор').map((i) => i.title),
    ['Повтор', 'Повтор все', 'Повтор трека', 'Список повторный']);
  const twins = [entry('Тема А'), entry('Тема Б')];
  assert.deepEqual(rankEntries(twins, 'тема').map((i) => i.title), ['Тема А', 'Тема Б']);
});

test('rankEntries drops entries that miss any token and tolerates bad input', async () => {
  const { rankEntries } = await palette;
  const items = [entry('Таймер сна', { keywords: ['sleep'] }), entry('Моя волна')];
  assert.deepEqual(rankEntries(items, 'sleep').map((i) => i.title), ['Таймер сна']);
  assert.deepEqual(rankEntries(items, 'волна сон'), []);
  assert.deepEqual(rankEntries(null, 'в'), []);
  assert.deepEqual(rankEntries(undefined, ''), []);
});

test('transliteration and layout-independent keywords are searchable', async () => {
  const { rankEntries } = await palette;
  const items = [
    entry('Перемешать', { keywords: ['shuffle', 'шафл'] }),
    entry('Следующий трек', { keywords: ['next', 'skip'] }),
  ];
  assert.equal(rankEntries(items, 'shuffle')[0].title, 'Перемешать');
  assert.equal(rankEntries(items, 'next')[0].title, 'Следующий трек');
  // «ё» в запросе и в данных считается одной буквой
  assert.equal(rankEntries([entry('Тёмный режим')], 'темный')[0].title, 'Тёмный режим');
});

test('buildSections groups entries by first appearance and keeps their order', async () => {
  const { buildSections } = await palette;
  const items = [
    entry('Пауза', { group: 'Управление' }),
    entry('Главная', { group: 'Навигация' }),
    entry('Следующий', { group: 'Управление' }),
    entry('Таймер сна', { group: 'Таймер сна' }),
  ];
  const sections = buildSections(items);
  assert.deepEqual(sections.map((section) => section.label), ['Управление', 'Навигация', 'Таймер сна']);
  assert.deepEqual(sections[0].items.map((item) => item.title), ['Пауза', 'Следующий']);
});

test('buildSections hides submenu containers and their children in the main list', async () => {
  const { buildSections } = await palette;
  const items = [
    entry('Управление', { group: 'Управление' }),
    entry('Таймер сна', { group: 'Таймер сна', submenu: 'sleep' }),
    entry('15 мин', { group: 'Таймер сна', parent: 'sleep' }),
    entry('30 мин', { group: 'Таймер сна', parent: 'sleep' }),
  ];
  const sections = buildSections(items);
  assert.deepEqual(sections.map((section) => section.label), ['Управление', 'Таймер сна']);
  assert.deepEqual(sections[1].items.map((item) => item.title), ['Таймер сна']);
});

test('buildSections flat mode drops containers so search can match the real options', async () => {
  const { buildSections } = await palette;
  const items = [
    entry('Таймер сна', { submenu: 'sleep' }),
    entry('15 мин', { parent: 'sleep' }),
  ];
  const flat = buildSections(items, { flat: true });
  assert.equal(flat.length, 1);
  assert.equal(flat[0].label, null);
  assert.deepEqual(flat[0].items.map((item) => item.title), ['15 мин']);
});

test('buildSections tolerates bad input and falls back to a generic label', async () => {
  const { buildSections } = await palette;
  assert.deepEqual(buildSections(null), []);
  assert.deepEqual(buildSections(undefined, { flat: true })[0].items, []);
  assert.equal(buildSections([{ id: 'x', title: 'Без группы' }])[0].label, 'Прочее');
});

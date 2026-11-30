import { GENRES } from './genres';

// Кривые эквалайзера по жанрам: 31, 62, 125, 250, 500, 1к, 2к, 4к, 8к, 16к Гц (дБ).
export const GENRE_EQ = {
  pop: [1, 2, 1, 0, -1, 0, 2, 3, 2, 1],
  rock: [3, 2, 1, -1, -1, 1, 3, 4, 3, 2],
  'hip-hop': [6, 5, 3, 1, -1, -1, 1, 2, 1, 2],
  electronic: [5, 4, 2, 0, -1, 0, 1, 3, 4, 4],
  jazz: [1, 1, 0, 1, 2, 2, 1, 1, 2, 2],
  classical: [0, 0, 0, 0, -1, 0, 1, 2, 3, 3],
  metal: [4, 3, 1, -2, -2, 0, 3, 4, 3, 2],
  indie: [1, 1, 1, 0, 0, 1, 2, 2, 2, 1],
  rnb: [4, 4, 2, 1, 0, 0, 1, 2, 1, 1],
  reggae: [3, 3, 2, 0, -1, 0, 1, 2, 1, 0],
  folk: [0, 1, 1, 2, 2, 1, 1, 2, 1, 0],
  soundtracks: [2, 2, 1, 0, 0, 0, 1, 2, 3, 3],
  phonk: [6, 5, 3, 0, -2, -1, 1, 3, 2, 1],
  synthwave: [3, 3, 1, 0, -1, 0, 2, 3, 3, 2],
  lofi: [3, 2, 1, 0, -1, -2, -2, -3, -4, -5],
  ambient: [2, 2, 1, 0, 0, -1, 0, 1, 2, 3],
  world: [1, 1, 1, 1, 1, 1, 1, 2, 2, 1],
  latin: [3, 3, 2, 1, 0, 1, 2, 2, 2, 1],
  experimental: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  blues: [2, 2, 1, 2, 2, 1, 1, 1, 0, -1],
};

// Дополнительные слова, по которым жанр узнаётся в названиях треков.
const EXTRA = {
  electronic: ['hardstyle', 'nightcore', 'eurodance', 'bass boosted', 'edm'],
  phonk: ['phonk', 'фонк'],
  lofi: ['lo-fi', 'lo fi', 'lofi', 'лоуфай', 'лофи'],
  synthwave: ['synthwave', 'retrowave', 'outrun', 'синтвейв'],
  metal: ['metalcore', 'deathcore'],
  'hip-hop': ['hip-hop', 'hip hop', 'rap', 'рэп', 'реп'],
  ambient: ['ambient', 'эмбиент'],
};

const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const edge = (word) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(word)}(?![\\p{L}\\p{N}])`, 'iu');

// Для каждого жанра (и поджанров) — список проверок по словам. Поджанр засчитывается родителю.
const RULES = GENRES.map((parent) => {
  const words = new Set([parent.name, parent.query, ...parent.aliases, ...(EXTRA[parent.id] ?? [])]);
  for (const child of parent.children) [child.name, child.query, ...(child.aliases ?? [])].forEach((w) => words.add(w));
  return {
    id: parent.id,
    name: parent.name,
    tests: [...words].map((w) => w.trim()).filter((w) => w.length >= 3).map(edge),
  };
}).filter((rule) => GENRE_EQ[rule.id]);

// Узкие жанры (лоуфай, фонк…) важнее широких: «lofi hip hop» — это лоуфай, а не хип-хоп.
const BROAD = new Set(['pop', 'rock', 'hip-hop', 'electronic', 'indie', 'world', 'metal']);

function score(text) {
  const result = new Map();
  if (!text) return result;
  for (const rule of RULES) {
    const hits = rule.tests.reduce((count, test) => count + (test.test(text) ? 1 : 0), 0);
    if (hits) result.set(rule.id, hits * (BROAD.has(rule.id) ? 1 : 1.5));
  }
  return result;
}

// Подсказка (страница жанра) важнее слов в названии. Если ничего не найдено — null.
export function detectGenre(track, hint = '') {
  const fromHint = [...score(hint).entries()].sort((a, b) => b[1] - a[1])[0];
  if (fromHint) return fromHint[0];
  const fromTrack = [...score(`${track?.title ?? ''} ${track?.artist ?? ''}`).entries()].sort((a, b) => b[1] - a[1])[0];
  return fromTrack ? fromTrack[0] : null;
}

export const genreName = (id) => GENRES.find((g) => g.id === id)?.name ?? id;

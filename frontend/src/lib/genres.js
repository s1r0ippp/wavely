const genre = (id, name, query, aliases = [], children = []) => ({ id, name, query, aliases, children });
const child = (id, name, query, aliases = []) => ({ id, name, query, aliases });

export const GENRES = [
  genre('pop', 'Поп', 'pop', ['поп-музыка', 'pop music'], [
    child('synth-pop', 'Синти-поп', 'synth pop', ['synthpop', 'синт-поп']),
    child('dance-pop', 'Дэнс-поп', 'dance pop', ['танцевальный поп']),
    child('indie-pop', 'Инди-поп', 'indie pop'),
    child('k-pop', 'Кей-поп', 'k-pop', ['к-поп', 'корейский поп']),
  ]),
  genre('rock', 'Рок', 'rock', ['рок-музыка'], [
    child('alternative-rock', 'Альтернативный рок', 'alternative rock', ['альтернатива', 'альт-рок', 'alt rock']),
    child('punk-rock', 'Панк', 'punk rock', ['панк-рок', 'punk']),
    child('post-rock', 'Пост-рок', 'post rock', ['postrock']),
    child('grunge', 'Гранж', 'grunge'),
    child('post-punk', 'Пост-панк', 'post punk', ['postpunk', 'постпанк']),
    child('hard-rock', 'Хард-рок', 'hard rock'),
  ]),
  genre('hip-hop', 'Хип-хоп', 'hip hop', ['hiphop', 'хипхоп', 'рэп', 'rap', 'реп'], [
    child('trap', 'Трэп', 'trap', ['треп']),
    child('boom-bap', 'Бум-бэп', 'boom bap', ['бумбэп', 'бум-бап']),
    child('grime', 'Грайм', 'grime'),
    child('cloud-rap', 'Клауд-рэп', 'cloud rap', ['клауд-реп']),
    child('drill', 'Дрилл', 'drill'),
  ]),
  genre('electronic', 'Электроника', 'electronic', ['электронная музыка', 'electronica', 'электро', 'edm'], [
    child('house', 'Хаус', 'house'),
    child('techno', 'Техно', 'techno'),
    child('drum-and-bass', 'Драм-н-бейс', 'drum and bass', ['drum & bass', 'dnb', 'd&b', 'драм-энд-бейс', 'драмнбейс']),
    child('trance', 'Транс', 'trance'),
    child('dubstep', 'Дабстеп', 'dubstep'),
    child('garage', 'Гэридж', 'uk garage', ['garage', 'геридж']),
  ]),
  genre('jazz', 'Джаз', 'jazz', [], [
    child('swing', 'Свинг', 'swing'),
    child('bebop', 'Бибоп', 'bebop'),
    child('jazz-fusion', 'Джаз-фьюжн', 'jazz fusion', ['fusion', 'фьюжн']),
    child('smooth-jazz', 'Смус-джаз', 'smooth jazz', ['гладкий джаз']),
  ]),
  genre('classical', 'Классика', 'classical', ['классическая музыка', 'classical music'], [
    child('baroque', 'Барокко', 'baroque'),
    child('romantic', 'Романтизм', 'romantic classical', ['romanticism']),
    child('neoclassical', 'Неоклассика', 'neoclassical', ['neo classical']),
    child('opera', 'Опера', 'opera'),
  ]),
  genre('metal', 'Метал', 'metal', ['металл'], [
    child('death-metal', 'Дэт-метал', 'death metal', ['дет-метал']),
    child('power-metal', 'Пауэр-метал', 'power metal'),
    child('nu-metal', 'Нью-метал', 'nu metal', ['ню-метал', 'new metal']),
    child('black-metal', 'Блэк-метал', 'black metal', ['блек-метал']),
    child('heavy-metal', 'Хеви-метал', 'heavy metal', ['хэви-метал']),
  ]),
  genre('indie', 'Инди', 'indie', ['independent'], [
    child('shoegaze', 'Шугейз', 'shoegaze', ['шугейзинг', 'shoegazing']),
    child('dream-pop', 'Дрим-поп', 'dream pop'),
    child('indie-rock', 'Инди-рок', 'indie rock'),
  ]),
  genre('rnb', 'Ритм-н-блюз', 'rnb', ['r&b', 'rhythm and blues', 'ритм-энд-блюз', 'ар-эн-би'], [
    child('soul', 'Соул', 'soul'),
    child('neo-soul', 'Неосоул', 'neo soul', ['нео-соул']),
    child('funk', 'Фанк', 'funk'),
    child('contemporary-rnb', 'Современный R&B', 'contemporary rnb', ['современный ритм-н-блюз']),
  ]),
  genre('reggae', 'Регги', 'reggae', ['реггей'], [
    child('dub', 'Даб', 'dub'),
    child('ska', 'Ска', 'ska'),
    child('dancehall', 'Дэнсхолл', 'dancehall', ['дансхолл']),
  ]),
  genre('folk', 'Фолк', 'folk', ['народная музыка'], [
    child('indie-folk', 'Инди-фолк', 'indie folk'),
    child('country', 'Кантри', 'country'),
    child('folk-rock', 'Фолк-рок', 'folk rock'),
  ]),
  genre('soundtracks', 'Саундтреки', 'soundtrack', ['soundtracks', 'ost', 'саундтрек'], [
    child('game-soundtracks', 'Игровые', 'video game soundtrack', ['игровые саундтреки', 'game music', 'vgm']),
    child('film-soundtracks', 'Кино', 'film soundtrack', ['киномузыка', 'movie soundtrack']),
    child('anime-soundtracks', 'Аниме', 'anime soundtrack', ['anime', 'аниме-саундтреки']),
  ]),
  genre('phonk', 'Фонк', 'phonk', ['fonk'], [
    child('drift-phonk', 'Дрифт-фонк', 'drift phonk', ['drift', 'дрифт']),
    child('brazilian-phonk', 'Бразильский фонк', 'brazilian phonk', ['brazilian', 'бразильский', 'бразилиан фонк']),
    child('memphis-phonk', 'Мемфис-фонк', 'memphis phonk', ['мемфис']),
  ]),
  genre('synthwave', 'Синтвейв', 'synthwave', ['ретровейв', 'retrowave', 'синт-вейв', 'синтвейв'], [
    child('darksynth', 'Дарксинт', 'darksynth', ['dark synth']),
    child('outrun', 'Аутран', 'outrun'),
    child('chillwave', 'Чиллвейв', 'chillwave', ['чилвейв']),
  ]),
  genre('lofi', 'Лоуфай', 'lo-fi', ['lofi', 'lo fi', 'лоу-фай', 'лоу фай', 'лофай', 'low fidelity'], [
    child('lofi-hip-hop', 'Лоуфай-хип-хоп', 'lo-fi hip hop', ['lofi hiphop', 'лофай хип-хоп']),
    child('chillhop', 'Чиллхоп', 'chillhop', ['чилхоп']),
  ]),
  genre('ambient', 'Эмбиент', 'ambient', ['эмбиэнт', 'амбиент'], [
    child('dark-ambient', 'Дарк-эмбиент', 'dark ambient', ['тёмный эмбиент', 'темный эмбиент', 'дарк амбиент']),
    child('space-ambient', 'Космический эмбиент', 'space ambient', ['космический амбиент']),
    child('drone', 'Дроун', 'drone', ['дрон']),
  ]),
  genre('world', 'Музыка мира', 'world music', ['world', 'этника', 'этническая музыка'], [
    child('afrobeat', 'Афробит', 'afrobeat', ['афро-бит']),
    child('celtic', 'Кельтская музыка', 'celtic', ['кельтский фолк']),
    child('indian-classical', 'Индийская классика', 'indian classical', ['индийская музыка']),
  ]),
  genre('latin', 'Латино', 'latin', ['латинская музыка', 'латиноамериканская музыка'], [
    child('salsa', 'Сальса', 'salsa'),
    child('bossa-nova', 'Босса-нова', 'bossa nova', ['босанова', 'босса нова']),
    child('reggaeton', 'Реггетон', 'reggaeton', ['реггэтон', 'reggaetón']),
    child('bachata', 'Бачата', 'bachata'),
  ]),
  genre('experimental', 'Экспериментальная музыка', 'experimental', ['экспериментальная', 'экспериментал', 'avant-garde', 'авангард'], [
    child('noise', 'Нойз', 'noise', ['шумовая музыка']),
    child('industrial', 'Индастриал', 'industrial'),
    child('idm', 'Интеллектуальная электроника', 'idm', ['intelligent dance music', 'айдиэм']),
  ]),
  genre('blues', 'Блюз', 'blues', [], [
    child('delta-blues', 'Дельта-блюз', 'delta blues'),
    child('blues-rock', 'Блюз-рок', 'blues rock'),
  ]),
];

export const POPULAR_GENRES = GENRES.slice(0, 12);

const CYRILLIC = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

function normalize(value) {
  return value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[а-яё]/g, (letter) => CYRILLIC[letter])
    .replace(/[^a-z0-9]/g, '');
}

const SEARCH_INDEX = GENRES.flatMap((parent) => [
  {
      descriptor: { id: parent.id, name: parent.name, query: parent.query, children: parent.children },
      values: [parent.id, parent.name, parent.query, ...parent.aliases],
    },
  ...parent.children.map(({ aliases, ...descriptor }) => ({
    descriptor: { ...descriptor, parentId: parent.id },
    values: [descriptor.id, descriptor.name, descriptor.query, ...aliases],
  })),
]).map(({ descriptor, values }) => ({ descriptor, values: [...new Set(values.map(normalize))] }));

// Rank the best matching alias for each genre, preserving catalog order for ties.
export function matchGenres(query) {
  if (typeof query !== 'string') return [];
  const needle = normalize(query);
  if (!needle) return [];
  return SEARCH_INDEX.map(({ descriptor, values }) => {
    const rank = values.reduce((best, value) => Math.min(best,
      value === needle ? 0 : value.startsWith(needle) ? 1 : value.includes(needle) ? 2 : 3), 3);
    return { descriptor, rank };
  }).filter(({ rank }) => rank < 3)
    .sort((a, b) => a.rank - b.rank)
    .map(({ descriptor }) => descriptor);
}

import { lang } from './i18n.js';

const pick = (ru, en) => (lang === 'en' ? en : ru);
// Invented data for viewing the interface in a plain browser, without Spotify.
// Simple generated covers: a flat ground with a few shapes.
const cover = (i) => {
  const [a, b, c] = [['#1f4e79', '#f2c1b6', '#e8e4da'], ['#d9d4c7', '#27453d', '#c4574a'], ['#3a2440', '#8fb8c9', '#e6d6ef'], ['#b8d0c4', '#1d2b3a', '#eef0e6'], ['#8c1f3f', '#f0b7c4', '#1e1a1f'], ['#23262b', '#b9c2cc', '#5f7fa6']][i % 6];
  const shapes = [
    `<circle cx="190" cy="120" r="84" fill="${b}"/><path d="M0 210h300v90H0z" fill="${c}"/>`,
    `<path d="M0 300 150 60l150 240z" fill="${b}"/><circle cx="222" cy="78" r="30" fill="${c}"/>`,
    `<path d="M40 0h50v300H40zM130 0h20v300h-20zM200 0h70v300h-70z" fill="${b}"/><path d="M0 130h300v36H0z" fill="${c}"/>`,
    `<path d="M0 0a300 300 0 0 0 300 300H0z" fill="${b}"/><circle cx="214" cy="86" r="40" fill="${c}"/>`,
    `<path d="M60 60h180v180H60z" fill="${b}"/><circle cx="150" cy="150" r="58" fill="${c}"/>`,
    `<path d="M0 80q75-60 150 0t150 0v50q-75 60-150 0T0 130zM0 200q75-60 150 0t150 0v30q-75 60-150 0T0 230z" fill="${b}"/><path d="M0 270h300v30H0z" fill="${c}"/>`,
  ][i % 6];
  return [{ url: 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300"><path d="M0 0h300v300H0z" fill="${a}"/>${shapes}</svg>`) }];
};
const artists = pick(['Северный цех', 'Анна Гайка', 'Третья смена', 'Медный дождь'], ['North Workshop', 'Anna Bolt', 'Third Shift', 'Copper Rain']).map((name, i) => ({ id: `r${i}`, uri: `demo:artist:${i}`, name, images: cover(i + 2) }));
const albums = pick(['Окалина', 'Тёплый металл', 'Ночной конвейер', 'Патина', 'Искры над рекой с очень длинным названием', 'Сварка'], ['Mill Scale', 'Warm Metal', 'Night Conveyor', 'Patina', 'Sparks Over a River With a Very Long Name', 'Welding']).map((name, i) => ({
  id: `a${i}`, uri: `demo:album:${i}`, name, artists: [artists[i % 4]], images: cover(i), release_date: `${2019 + i}-01-01`,
}));
const tracks = pick(['Первый болт', 'Гудок в шесть утра', 'Рыжая вода', 'Пружина', 'Дальний ангар', 'Тихий ход', 'Магнит', 'Последний трамвай', 'Стружка'], ['First Bolt', 'Whistle at Six', 'Red Water', 'Spring', 'Far Hangar', 'Slow Gear', 'Magnet', 'Last Tram', 'Shavings']).map((name, i) => ({
  id: `t${i}`, uri: `demo:track:${i}`, name, artists: [artists[i % 4]], album: albums[i % 6], duration_ms: 95000 + ((i * 137) % 300) * 1000,
}));
const playlists = pick(['В дорогу', 'Под работу', 'Вечер'], ['For the Road', 'While Working', 'Evening']).map((name, i) => ({ id: `p${i}`, uri: `demo:playlist:${i}`, name, images: cover(i + 3), owner: { id: 'demo', display_name: pick('Демо', 'Demo') } }));
const page = (items) => ({ items, next: null });
const state = {
  item: tracks[2], progress_ms: 61000, is_playing: true, shuffle_state: false, repeat_state: 'off',
  device: { id: 'd0', name: pick('Демо-компьютер', 'Demo computer'), volume_percent: 60, supports_volume: true },
};
let since = Date.now();
let signedIn = !location.hash.includes('login');

function api(method, path, body) {
  const url = new URL(path, 'http://demo');
  const p = url.pathname;
  const q = url.searchParams;
  if (state.is_playing) state.progress_ms += Date.now() - since;
  since = Date.now();
  if (p.startsWith('/me/library') && method !== 'GET') return null;
  if (method !== 'GET' && p.includes('/playlists')) {
    if (p === '/me/playlists') { const made = { id: `n${playlists.length}`, uri: `demo:playlist:n${playlists.length}`, name: body.name, images: [], owner: { id: 'demo', display_name: pick('Демо', 'Demo') }, own: [] }; playlists.push(made); return made; }
    const list = playlists.find((x) => x.id === p.split('/')[2]);
    list.own ??= [...tracks];
    if (method === 'PUT') list.name = body.name;
    if (method === 'POST') list.own.push(...body.uris.map((u) => tracks.find((t) => t.uri === u)));
    if (method === 'DELETE') list.own = list.own.filter((t) => t.uri !== body.items[0].uri);
    return null;
  }
  if (method !== 'GET') {
    const jump = (d) => { state.item = tracks[(tracks.indexOf(state.item) + d + tracks.length) % tracks.length]; state.progress_ms = 0; };
    if (p.endsWith('/play')) {
      const uri = body?.uris?.[0] || body?.offset?.uri;
      state.context = body?.context_uri ? { uri: body.context_uri } : body ? null : state.context;
      if (body) { state.item = tracks.find((t) => t.uri === uri) || tracks[0]; state.progress_ms = 0; }
      state.is_playing = true;
    }
    if (p.endsWith('/pause')) state.is_playing = false;
    if (p.endsWith('/next')) jump(1);
    if (p.endsWith('/previous')) jump(-1);
    if (p.endsWith('/seek')) state.progress_ms = Number(q.get('position_ms'));
    if (p.endsWith('/shuffle')) state.shuffle_state = q.get('state') === 'true';
    if (p.endsWith('/repeat')) state.repeat_state = q.get('state');
    if (p.endsWith('/volume')) state.device.volume_percent = Number(q.get('volume_percent'));
    return null;
  }
  const id = p.split('/')[2];
  if (p === '/me') return { id: 'demo', display_name: pick('Демо', 'Demo'), images: [] };
  if (p === '/me/library/contains') return [false];
  if (p === '/me/player') return structuredClone(state);
  if (p === '/me/player/queue') return { queue: tracks.slice(tracks.findIndex((t) => t.uri === state.item.uri) + 1) };
  if (p === '/me/player/devices') return { devices: [{ ...state.device, is_active: true }] };
  if (p === '/me/player/recently-played') return page(tracks.slice(0, 5).map((track) => ({ track })));
  if (p === '/me/top/tracks') return page(tracks.slice(3, 8));
  if (p === '/me/top/artists') return page(artists);
  if (p === '/me/albums') return page(albums.map((album) => ({ album })));
  if (p === '/me/tracks') return page(tracks.map((track, i) => ({ track, added_at: new Date(Date.now() - i * 40 * 864e5) })));
  if (p === '/me/playlists') return page(playlists);
  if (p === '/search') {
    const hit = (list) => page(list.filter((x) => x.name.toLowerCase().includes(q.get('q').toLowerCase())));
    return { tracks: hit(tracks), albums: hit(albums), artists: hit(artists), playlists: hit(playlists) };
  }
  if (p.startsWith('/albums/')) return p.endsWith('/tracks') ? page(tracks) : albums.find((a) => a.id === id);
  if (p.startsWith('/playlists/')) return p.endsWith('/items') ? page((playlists.find((x) => x.id === id).own || tracks).map((item, i) => ({ item, added_at: new Date(Date.now() - i * 9 * 864e5) }))) : playlists.find((x) => x.id === id);
  if (p.startsWith('/artists/')) return p.endsWith('/albums') ? page(albums) : artists.find((a) => a.id === id);
  throw { status: 404, message: 'Нет в демо' };
}

// ---------- demo of the "my files" section ----------
const heard = {};
export const listen = async (name, fn) => { heard[name] = fn; };
const emit = (name, payload) => heard[name]?.({ payload });
export const coverUrl = (id) => cover(id)[0].url;
let myRoots = location.hash.includes('empty') || location.hash.includes('login') ? [] : [pick('D:\\Музыка', 'D:\\Music')];
const myTracks = Array.from({ length: 240 }, (_, i) => ({
  id: i + 1, title: tracks[i % 9].name + (i < 9 ? '' : ` ${Math.floor(i / 9) + 1}`), artist: artists[i % 4].name, album: albums[i % 6].name,
  genre: pick(['Рок', 'Джаз', 'Эмбиент'], ['Rock', 'Jazz', 'Ambient'])[i % 3], year: 2019 + (i % 6), track_no: i, duration_ms: tracks[i % 9].duration_ms, liked: i % 11 === 0, added: 0,
}));
let myLists = [{ id: 1, name: pick('Гараж', 'Garage'), tracks: [3, 5, 8] }];
let lastId = 1;
const mine = { queue: [], index: 0, playing: false, position: 0, shuffle: false, repeat: 'off', volume: 0.7 };
const tell = () => emit('local-state', {
  id: mine.queue[mine.index] ?? null, playing: mine.playing, position_ms: mine.position, shuffle: mine.shuffle,
  repeat: mine.repeat, volume: mine.volume, next: mine.queue.slice(mine.index + 1, mine.index + 21),
});
setInterval(() => { if (mine.playing) { mine.position += 1000; tell(); } }, 1000);
function localDemo(name, args) {
  const some = (from, reason) => myTracks.slice(from, from + 12).map((t) => ({ id: t.id, reason }));
  if (name === 'local_library') return { roots: myRoots, tracks: myRoots.length ? myTracks : [], playlists: structuredClone(myLists) };
  if (name === 'local_feed') return myRoots.length ? [
    { title: 'Для тебя', items: myTracks.slice(0, 30).map((t, i) => ({ id: t.id, reason: [`Часто слушаешь: ${t.artist}`, `Твой жанр: ${t.genre}`, 'Ещё не слушал'][i % 3] })) },
    { title: 'Похоже на «Пружина»', items: some(40, 'Тот же жанр: Рок') }, { title: 'Давно не включал', items: some(70, 'Ты это лайкнул') },
  ] : [];
  if (name === 'local_playlist_create') { myLists.push({ id: ++lastId, name: args.name, tracks: [] }); return lastId; }
  if (name.startsWith('local_playlist_')) {
    const list = myLists.find((l) => l.id === args.id);
    if (name.endsWith('rename')) list.name = args.name;
    if (name.endsWith('delete')) myLists = myLists.filter((l) => l !== list);
    if (name.endsWith('remove')) list.tracks = list.tracks.filter((t) => t !== args.track);
    if (name.endsWith('add')) { if (list.tracks.includes(args.track)) return false; list.tracks.push(args.track); return true; }
    return;
  }
  if (name === 'local_lyrics') return args.id % 2 ? '[00:00.00]Первая строка для проверки\n[00:02.00]Вторая строка для проверки\n[00:04.00]Третья строка для проверки' : null;
  if (name === 'local_add_folder') { myRoots = [pick('D:\\Музыка', 'D:\\Music')]; return true; }
  if (name === 'local_remove_folder') { myRoots = myRoots.filter((r) => r !== args.path); return; }
  if (name === 'local_play') { Object.assign(mine, { queue: args.ids, index: args.index, playing: true, position: 0 }); return tell(); }
  if (name === 'local_control') {
    const { action, value } = args;
    if (action === 'toggle') mine.playing = !mine.playing;
    else if (action === 'pause') mine.playing = false;
    else if (action === 'next') { mine.index = Math.min(mine.index + 1, mine.queue.length - 1); mine.position = 0; }
    else if (action === 'previous') { mine.index = Math.max(mine.index - 1, 0); mine.position = 0; }
    else if (action === 'seek') mine.position = value;
    else if (action === 'enqueue') mine.queue.splice(mine.index + 1, 0, value);
    else if (action === 'jump') { mine.index += value + 1; mine.position = 0; }
    else mine[action] = value;
    return tell();
  }
}

export async function invoke(name, args) {
  if (name.startsWith('local_')) return localDemo(name, args);
  if (name === 'account') return { client_id: null, signed_in: signedIn, redirect: 'http://127.0.0.1:8898/callback' };
  if (name === 'login') { signedIn = true; return; }
  if (name === 'can_edit') return true;
  if (name === 'logout') { signedIn = false; return; }
  if (name === 'api') return api(args.method, args.path, args.body);
}

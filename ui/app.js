import { lang, say, translate, translatePage } from './i18n.js';

translatePage();

// Outside Tauri (a plain browser) the UI runs on invented demo data.
const demo = window.__TAURI__ ? null : await import('./demo.js');
const { invoke } = window.__TAURI__?.core ?? demo;
const { listen } = window.__TAURI__?.event ?? demo;
const coverUrl = demo?.coverUrl ?? ((id, size) => `${window.__TAURI__.core.convertFileSrc(String(id), 'cover')}?s=${size}`);

const $ = (s) => document.querySelector(s);
const get = (path) => invoke('api', { method: 'GET', path, body: null });

/** Builds an element. Text always goes in as a text node, never as HTML. */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter((k) => k != null && k !== false));
  return el;
}

const ICONS = {
  home: '<path d="M3 20V9l9-6 9 6v11h-6v-6H9v6z"/>',
  search: '<path d="M4 4h11v11H4zM15 15l6 6"/>',
  albums: '<path d="M3 8h18v13H3zM6 4h12M12 11v7M9 14.500h6"/>',
  tracks: '<path d="M4 6h16M4 12h16M4 18h9"/>',
  play: '<path class="f" d="M6 3l15 9-15 9z"/>',
  pause: '<path class="f" d="M5 4h5v16H5zM14 4h5v16h-5z"/>',
  back: '<path d="M15 4l-8 8 8 8"/>',
  forward: '<path d="M9 4l8 8-8 8"/>',
  next: '<path class="f" d="M4 4l11 8-11 8zM17 4h3v16h-3z"/>',
  prev: '<path class="f" d="M20 4L9 12l11 8zM4 4h3v16H4z"/>',
  shuffle: '<path d="M3 6h4l9 12h5M3 18h4l3-4M13 9l3-3h5M18 3l3 3-3 3M18 15l3 3-3 3"/>',
  repeat: '<path d="M4 12V6h15M16 3l3 3-3 3M20 12v6H5M8 15l-3 3 3 3"/>',
  device: '<path d="M3 4h18v12H3zM8 21h8M12 16v5"/>',
  volume: '<path d="M3 9h4l6-5v16l-6-5H3zM17 8v8M21 5v14"/>',
  feed: '<path d="M4 4h16v7H4zM4 15h16M4 20h10"/>',
  heart: '<path d="M12 20l-9-9V7l3-3h3l3 3 3-3h3l3 3v4z"/>',
  bars: '<path d="M5 20V11M12 20V4M19 20v-7"/>',
  dots: '<path class="f" d="M4 10h4v4H4zM10 10h4v4h-4zM16 10h4v4h-4z"/>',
  plus: '<path d="M12 4v16M4 12h16"/>',
  folder: '<path d="M3 5h7l2 3h9v12H3z"/>',
  note: '<path d="M8 18V5l11-2v13M3 16h5v5H3zM14 14h5v5h-5z"/>',
};
function icon(name) {
  const t = document.createElement('template');
  t.innerHTML = `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
  return t.content.firstChild;
}

const missingArt = new Set();
const noart = () => h('div', { class: 'noart' }, icon('note'));
const art = (images, big) => {
  const url = images?.length ? (big ? images[0] : images[images.length - 1]).url : null;
  return url && !missingArt.has(url) ? h('img', { src: url, alt: '', loading: 'lazy', onerror: (e) => { missingArt.add(url); e.target.replaceWith(noart()); } }) : noart();
};
const time = (ms) => {
  const s = Math.floor((ms || 0) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const plural = new Intl.PluralRules(lang);
const songs = (n) => `${n} ${{ one: say('трек'), few: say('трека') }[plural.select(n)] || say('треков')}`;
const relative = new Intl.RelativeTimeFormat(lang, { numeric: 'auto', style: 'short' });
function ago(date) {
  const days = Math.round((new Date(date) - Date.now()) / 864e5);
  if (Number.isNaN(days)) return '';
  const [size, unit] = days > -7 ? [1, 'day'] : days > -30 ? [7, 'week'] : days > -365 ? [30, 'month'] : [365, 'year'];
  return relative.format(Math.round(days / size), unit);
}
const names = (list) => (list || []).map((a) => a.name).join(', ');

let toastTimer;
function toast(text) {
  $('#toast').textContent = text;
  $('#toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('#toast').classList.remove('show'), 4500);
}
function explain(e) {
  if (e?.status === 429) return say('Spotify просит притормозить. Подожди немного и попробуй снова');
  if (e?.status === 403) return say('Spotify сейчас не разрешает это действие');
  return translate(e?.message || String(e));
}
function report(e) {
  if (e?.status === 401) {
    signedIn = false;
    drawSide();
    if (source === 'local') return toast(say('Вход в Spotify устарел. Войди ещё раз'));
    return showLogin(say('Вход устарел. Войди ещё раз'));
  }
  toast(explain(e));
}

// ---------- player ----------
// One player bar, two sources that never sound together: 'local' or 'spotify'.
let source = 'local';
let signedIn = false;
let player = null;
let playerAt = 0;
let lastPlay = null;
let pollTimer;
let running = false;
let seeking = false;
let queueFor;

const position = () =>
  !player?.item ? 0 : Math.min(player.item.duration_ms, player.progress_ms + (player.is_playing && !waiting ? Date.now() - playerAt : 0));

function schedule(ms) {
  clearTimeout(pollTimer);
  if (running && signedIn && source === 'spotify') pollTimer = setTimeout(poll, ms);
}
// Spotify reports "playing" even when no sound has arrived yet. The bar moves
// only once the reported position does, and a stuck track is started again.
let waiting = false;
let seen = null;
let stuckAt = 0;
let tries = 0;
let recovering = false;
function checkProgress(state) {
  const uri = state?.item?.uri;
  if (!uri || !state.is_playing) {
    seen = null;
    stuckAt = 0;
    return false;
  }
  const same = seen?.uri === uri;
  if (same && Date.now() - seen.at < 900) return waiting;
  const step = same ? state.progress_ms - seen.pos : 0;
  const moved = same ? step > 200 || step < -1500 : state.progress_ms > 1500;
  seen = { uri, pos: state.progress_ms, at: Date.now() };
  if (moved) {
    stuckAt = 0;
    tries = 0;
    return false;
  }
  stuckAt ||= Date.now();
  if (Date.now() - stuckAt > 9000 && sdk && ownDevice === state.device?.id) recover(state);
  return true;
}
async function recover(state) {
  if (recovering) return;
  recovering = true;
  tries++;
  let pause = 0;
  try {
    const { item, context } = state;
    const from = lastPlay?.uris?.indexOf(item.uri) ?? -1;
    const body = context?.uri
      ? { context_uri: context.uri, offset: { uri: item.uri }, position_ms: state.progress_ms }
      : { uris: from >= 0 ? lastPlay.uris.slice(from) : [item.uri], position_ms: state.progress_ms };
    if (tries > 2) {
      tries = 0;
      pause = 20000; // then start over, more slowly
      toast(say('Звук не доходит: связь с серверами Spotify обрывается. Krabplay продолжит, как только она вернётся'));
      return;
    }
    if (tries === 2) {
      sdk.disconnect();
      ownDevice = null;
      await sdk.connect();
      for (let i = 0; i < 30 && !ownDevice; i++) await new Promise((done) => setTimeout(done, 500));
    }
    if (ownDevice && source === 'spotify') {
      await invoke('api', { method: 'PUT', path: `/me/player/play?device_id=${encodeURIComponent(ownDevice)}`, body });
    }
  } catch { /* the next check tries again or tells the user */ } finally {
    stuckAt = Date.now() + pause;
    recovering = false;
    schedule(1000);
  }
}
async function poll() {
  let wait = document.hidden ? 20000 : 5000;
  try {
    const fresh = await get('/me/player');
    if (source !== 'spotify') return;
    // The server only estimates progress. In this window, ask the player itself.
    if (fresh && sdk && ownDevice && fresh.device?.id === ownDevice) {
      const real = await Promise.race([sdk.getCurrentState(), new Promise((done) => setTimeout(done, 2000))]);
      if (real) Object.assign(fresh, { progress_ms: real.position, is_playing: !real.paused });
      else if (fresh.is_playing) fresh.progress_ms = 0; // nothing is loaded here, so nothing sounds
    } else if (isGhost(fresh?.device)) fresh.is_playing = false;
    waiting = checkProgress(fresh);
    if (waiting) wait = Math.min(wait, 1500);
    player = fresh;
    playerAt = Date.now();
    drawDeck();
    const uri = player?.item?.uri ?? null;
    if (uri !== queueFor) {
      queueFor = uri;
      drawQueue();
    }
  } catch (e) {
    if (e?.status === 401) return report(e);
    wait = Math.max(15000, (e?.retry_after || 0) * 1000);
  }
  schedule(wait);
}

/** Sends a player command. With no active device, falls back to one that is open. */
async function command(method, path, body = null) {
  try {
    await invoke('api', { method, path, body });
  } catch (e) {
    if (e?.status === 403 && body === null && /\/(play|pause)(\?|$)/.test(path)) return schedule(0); // already in that state
    if (e?.status !== 404) return report(e);
    try {
      const { devices } = await get('/me/player/devices');
      const device = devices.find((d) => d.id === target()) || devices.find((d) => d.is_active && !isGhost(d)) || devices.find((d) => !d.is_restricted && !isGhost(d));
      if (!device) return toast(say('Плеер ещё подключается. Попробуй через пару секунд'));
      const url = path + (path.includes('?') ? '&' : '?') + 'device_id=' + encodeURIComponent(device.id);
      await invoke('api', { method, path: url, body });
    } catch (e2) {
      return report(e2);
    }
  }
  schedule(600);
}
function useSource(name) {
  if (source === name) return;
  source = name;
  player = null;
  queueFor = undefined;
  waiting = false;
  seen = null;
  clearTimeout(pollTimer);
  drawDeck();
  drawQueue();
}
async function play(body) {
  if (body?.local) return playLocal(body.local, body.index, body.ctx);
  if (source === 'local') {
    await local('pause');
    useSource('spotify');
  }
  lastPlay = body;
  tries = 0;
  sdk?.activateElement();
  if (!demo && !(await playerReady())) return;
  return command('PUT', '/me/player/play' + (target() ? `?device_id=${encodeURIComponent(target())}` : ''), body);
}

// Spotify's official Web Playback SDK: makes this window a Spotify device of its own.
let sdk = null;
let ownDevice = null;
let chosenDevice = null;
const target = () => chosenDevice || ownDevice;
/** A Krabplay that Spotify still lists after its window was closed. */
const isGhost = (device) => !!device && device.id !== ownDevice && device.id !== chosenDevice && pastDevices().includes(device.id);
/** Player ids this computer has used, so a Krabplay on another computer is left alone. */
const pastDevices = () => JSON.parse(localStorage.getItem('devices') || '[]');
/** Waits for this window's own player, so music never goes to a device nobody hears. */
async function playerReady() {
  if (target()) return true;
  if (!$('#sound').hidden) {
    toast(say('Чтобы Spotify играл прямо здесь, войди ещё раз'));
    return false;
  }
  toast(say('Подключаю плеер Spotify…'));
  if (!sdk) startSdk();
  for (let i = 0; i < 50 && !target(); i++) await new Promise((done) => setTimeout(done, 500));
  if (target()) return true;
  toast(say('Плеер Spotify не подключился: связь обрывается. Krabplay пробует дальше, нажми play чуть позже'));
  return false;
}
const playsHere = () => sdk && ownDevice && player?.device?.id === ownDevice;

let starting = false;
async function startSdk(attempt = 1) {
  if (demo || sdk || (starting && attempt === 1)) return;
  starting = true;
  try {
    await invoke('playback_token');
  } catch (e) {
    if (e?.status === 403) $('#sound').hidden = false;
    starting = false;
    // A dropped connection is not a refusal: keep trying.
    if (signedIn && ![401, 403].includes(e?.status)) setTimeout(startSdk, 5000);
    return;
  }
  $('#sound').hidden = true;
  if (window.Spotify) return createSdk();
  window.onSpotifyWebPlaybackSDKReady = createSdk;
  const script = h('script', { src: 'https://sdk.scdn.co/spotify-player.js' });
  script.onerror = () => {
    script.remove();
    if (attempt === 4) toast(say('Плеер Spotify не загружается: связь обрывается. Krabplay пробует дальше'));
    setTimeout(startSdk, Math.min(30000, 4000 * attempt), attempt + 1);
  };
  document.head.append(script);
}
function createSdk() {
  starting = false;
  if (sdk) return;
  sdk = new window.Spotify.Player({
    name: 'Krabplay',
    volume: Number(localStorage.getItem('volume') ?? 70) / 100,
    getOAuthToken: (use) => invoke('playback_token').then(use, report),
  });
  const refresh = () => route.page === 'devices' && go('devices', undefined, true);
  sdk.addListener('ready', async ({ device_id }) => {
    ownDevice = device_id;
    localStorage.setItem('devices', JSON.stringify([device_id, ...pastDevices().filter((id) => id !== device_id)].slice(0, 20)));
    refresh();
    // Take over from a closed Krabplay window, paused: its "music" was not real.
    const now = await get('/me/player').catch(() => null);
    if (isGhost(now?.device)) await send('PUT', '/me/player', { device_ids: [device_id], play: false }).catch(() => {});
    schedule(500);
  });
  sdk.addListener('not_ready', () => { ownDevice = null; refresh(); });
  sdk.addListener('player_state_changed', () => schedule(300));
  sdk.addListener('initialization_error', () => toast(say('На этом компьютере Spotify не может играть внутри Krabplay')));
  // Also fires when the connection drops, so ask before sending anyone to sign in.
  // If the sign-in is fine, the watch below reconnects.
  sdk.addListener('authentication_error', async () => {
    const refused = await invoke('playback_token').then(() => false, (e) => [401, 403].includes(e?.status));
    if (refused) $('#sound').hidden = false;
  });
  sdk.addListener('account_error', () => toast(say('Для звука внутри Krabplay нужен Spotify Premium')));
  sdk.addListener('playback_error', () => schedule(500)); // checkProgress retries and explains
  const mine = sdk;
  mine.connect();
  const watch = setInterval(() => {
    if (sdk !== mine) return clearInterval(watch);
    if (ownDevice || recovering) return;
    mine.disconnect();
    mine.connect();
  }, 20000);
}
function stopSdk() {
  sdk?.disconnect();
  sdk = ownDevice = chosenDevice = null;
  $('#sound').hidden = true;
}
const local = (action, value = null) => invoke('local_control', { action, value }).catch(report);
/** Runs a player button on whichever source is active. */
function act(action, value) {
  if (action === 'volume' && playsHere()) localStorage.setItem('volume', value);
  if (source === 'local') {
    if (action === 'volume') localStorage.setItem('volume', value);
    return local(action, action === 'volume' ? value / 100 : value);
  }
  const direct = playsHere() && {
    next: () => sdk.nextTrack(), previous: () => sdk.previousTrack(), seek: () => sdk.seek(value), volume: () => sdk.setVolume(value / 100),
  }[action];
  if (direct) return direct().then(() => schedule(600));
  const [method, path] = {
    next: ['POST', 'next'], previous: ['POST', 'previous'],
    shuffle: ['PUT', `shuffle?state=${value}`], repeat: ['PUT', `repeat?state=${value}`],
    volume: ['PUT', `volume?volume_percent=${value}`], seek: ['PUT', `seek?position_ms=${value}`],
  }[action];
  return command(method, `/me/player/${path}`);
}

function toggle() {
  if (source === 'local') return player?.item ? local('toggle') : playMix();
  if (!player?.item || isGhost(player.device)) return play(null);
  if (playsHere()) return sdk.togglePlay().then(() => schedule(300));
  const was = player.is_playing;
  player.progress_ms = position();
  playerAt = Date.now();
  player.is_playing = !was;
  drawDeck();
  command('PUT', was ? '/me/player/pause' : '/me/player/play');
}

const ic = (name, label, onclick, cls = '', pressed = null) =>
  h('button', { class: `ic ${cls}`, 'data-key': name === 'pause' ? 'play' : name, title: label, 'aria-label': label, 'aria-pressed': pressed, onclick }, icon(name));

let deckKey;
let shownUri;
function drawDeck() {
  const item = player?.item;
  document.body.classList.toggle('playing', !!player?.is_playing);
  document.querySelectorAll('.row').forEach((r) => r.classList.toggle('on', !!item && r.dataset.uri === item.uri));
  tick();
  drawLyrics();
  // Rebuild only on a real change, so polling never steals focus or a dragged slider.
  const key = JSON.stringify([waiting, source, isLiked(item), context(), item?.uri, player?.is_playing, player?.shuffle_state, player?.repeat_state, player?.device]);
  if (key === deckKey) return;
  deckKey = key;
  const focused = document.activeElement?.closest('#deck')?.id && document.activeElement.dataset.key;
  $('#now').replaceChildren(
    art((item?.album || item?.show)?.images),
    h('div', {},
      h('div', { class: 'cut' }, item?.name || say('Ничего не играет')),
      h('div', { class: 'sub cut' }, waiting ? say('Загружаю…') : item ? (item.artists ? artistLinks(item) : item.show?.name || '') : say('Выбери альбом или трек'))),
  );
  markPlaying();
  checkLiked(item);
  const shuffle = !!player?.shuffle_state;
  const repeat = player?.repeat_state || 'off';
  const nextRepeat = { off: 'context', context: 'track', track: 'off' }[repeat];
  const repeatLabel = { off: say('Повтор выключен'), context: say('Повтор всего'), track: say('Повтор трека') }[repeat];
  $('#controls').replaceChildren(
    ic('shuffle', say('Перемешать'), () => act('shuffle', !shuffle), shuffle ? 'on' : '', String(shuffle)),
    ic('prev', say('Предыдущий'), () => act('previous')),
    ic(player?.is_playing ? 'pause' : 'play', player?.is_playing ? say('Пауза') : say('Играть'), toggle, 'play'),
    ic('next', say('Следующий'), () => act('next')),
    ic('repeat', repeatLabel, () => act('repeat', nextRepeat), repeat === 'off' ? '' : 'on'),
  );
  const device = player?.device;
  const vol = h('input', {
    class: 'range', 'data-key': 'volume', type: 'range', min: 0, max: 100, value: device?.volume_percent ?? 50,
    'aria-label': say('Громкость'), disabled: !device || device.supports_volume === false,
    oninput: (e) => fill(e.target),
    onchange: (e) => act('volume', Number(e.target.value)),
  });
  fill(vol);
  $('#extra').replaceChildren(
    likeButton(),
    source === 'local' ? '' : ic('device', device ? say`Играет на: ${device.name}` : say('Выбрать устройство'), () => go('devices')),
    icon('volume'), vol,
  );
  if (item?.uri !== shownUri || !$('#stage').firstChild) {
    shownUri = item?.uri;
    $('#stage').replaceChildren(
      art((item?.album || item?.show)?.images, true),
      h('div', { class: 'title' }, item?.name || say('Ничего не играет')),
      h('div', { class: 'sub' }, item ? (item.artists ? artistLinks(item) : item.show?.name || '') : say('Выбери альбом или трек')),
      item?.album?.name ? h('div', { class: 'sub' }, say('Альбом: '), albumLink(item)) : '');
    $('#stage').getAnimations().forEach((a) => a.cancel());
    $('#stage').animate({ opacity: [0, 1] }, { duration: 200, easing: 'ease-out' });
    $('#now').getAnimations().forEach((a) => a.cancel());
    $('#now').animate({ opacity: [0, 1] }, { duration: 200, easing: 'ease-out' });
  }
  if (focused) document.querySelector(`#deck [data-key="${focused}"]`)?.focus();
  tick();
}
function fill(range) {
  range.style.setProperty('--v', `${(100 * range.value) / (range.max || 1)}%`);
}
function tick() {
  const seek = $('#seek');
  const total = player?.item?.duration_ms || 0;
  seek.disabled = !total;
  seek.max = total || 1;
  if (!seeking) seek.value = position();
  fill(seek);
  $('#from').textContent = total ? time(seek.value) : '';
  $('#to').textContent = total ? time(total) : '';
  moveLyrics();
}
async function drawQueue() {
  let list = [];
  try {
    list = source === 'local' ? player?.next || [] : (await get('/me/player/queue'))?.queue || [];
  } catch { /* the queue is optional, polling reports real problems */ }
  $('#queue-list').replaceChildren(...(list.length
    ? list.slice(0, 20).map((t, i) => h('button', { class: 'q', title: say('Включить'), onclick: () => jump(t, i) }, art((t.album || t.show)?.images),
        h('div', { class: 'cut' }, t.name, h('div', { class: 'sub cut' }, names(t.artists)))))
    : [h('p', { class: 'sub' }, say('Здесь появятся следующие треки'))]));
}

function jump(track, index) {
  if (source === 'local') return local('jump', index);
  const from = lastPlay?.uris?.indexOf(track.uri) ?? -1;
  if (from >= 0) return play({ uris: lastPlay.uris.slice(from) });
  return play(player?.context?.uri ? { context_uri: player.context.uri, offset: { uri: track.uri } } : { uris: [track.uri] });
}

// ---------- pieces ----------
const outside = (item) => item?.external_urls?.spotify &&
  h('button', { class: 'btn alt', onclick: () => invoke('open_link', { url: item.external_urls.spotify }).catch(report) }, say('Открыть в Spotify'));

const card = (item, sub, onclick) =>
  h('button', { class: 'card', onclick }, art(item.images, true), h('div', { class: 'cut name' }, item.name), h('div', { class: 'sub cut' }, sub));
const albumCard = (a) => card(a, names(a.artists), () => go('album', a.id));
const artistCard = (a) => card(a, say('Артист'), () => go('artist', a.id));
const playlistCard = (p) => card(p, p.owner?.display_name || say('Плейлист'), () => go('playlist', p.id));

/** `start(index)` returns the body for /me/player/play. The row plays; links and the menu inside it do not. */
function trackRow(track, index, start, album, options) {
  const full = track.album ? track : { ...track, album };
  const more = (e) => trackMenu(e, full, options);
  const row = h('div', { class: track.when ? 'row dated' : 'row', 'data-uri': track.uri, oncontextmenu: more, onclick: (e) => {
    if (e.target.closest('.go, .more')) return;
    if (player?.item?.uri === track.uri) toggle();
    else play(start(index));
  } },
    h('button', { class: 'num', 'aria-label': say`Играть: ${track.name}` }, h('span', {}, String(index + 1)), icon('bars'), icon('play'), icon('pause')),
    art(full.album?.images),
    h('div', { class: 'cut' }, h('span', { class: 'name' }, track.name), h('div', { class: 'sub cut' }, artistLinks(track))),
    h('div', { class: 'sub cut' }, track.note || albumLink(full)),
    track.when && h('span', { class: 'sub cut' }, track.when),
    h('span', { class: 'time' }, time(track.duration_ms)),
    h('button', { class: 'more', 'aria-label': say`Действия: ${track.name}`, title: say('Действия'), onclick: more }, icon('dots')));
  if (player?.item?.uri === track.uri) row.classList.add('on');
  return row;
}
const trackList = (tracks) => {
  const start = (i) => ({ uris: tracks.slice(i, i + 50).map((t) => t.uri) });
  return h('div', {}, tracks.map((t, i) => trackRow(t, i, start)));
};
/** Column names for a track table. */
const columns = (third = say('Альбом'), dated = false) => h('div', { class: dated ? 'cols dated' : 'cols' },
  h('span', { class: 'num' }, lang === 'en' ? '#' : '№'), h('span'), h('span', {}, say('Название')), h('span', {}, third), dated && h('span', {}, say('Добавлен')), h('span', { class: 'time' }, say('Время')), h('span'));
/** A row of covers with arrows. */
function shelf(title, cards) {
  const row = h('div', { class: 'shelf' }, cards);
  const move = (side) => row.scrollBy({ left: side * row.clientWidth * 0.8, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  return h('section', { class: 'block' },
    h('div', { class: 'shelf-head' }, h('h2', {}, title), ic('back', say('Листать назад'), () => move(-1)), ic('forward', say('Листать вперёд'), () => move(1))), row);
}
const block = (title, body) => h('section', { class: 'block' }, h('h2', {}, title), body);
const empty = (text) => h('p', { class: 'empty' }, text);
const uniq = (list) => [...new Map(list.filter(Boolean).map((t) => [t.uri, t])).values()];

/** Loads pages of 50 on demand. `add` receives raw items and the start offset. */
function pager(path, add) {
  let offset = 0;
  let total = 0;
  const more = h('button', { class: 'btn alt', style: 'margin-top:20px', onclick: () => load().catch(report) }, say('Показать ещё'));
  async function load() {
    more.disabled = true;
    try {
      const page = await get(`${path}?limit=50&offset=${offset}`);
      add(page.items || [], offset);
      offset += (page.items || []).length;
      total = page.total ?? offset;
      more.hidden = !page.next || !page.items?.length;
      return offset;
    } finally {
      more.disabled = false;
    }
  }
  new IntersectionObserver(([e]) => e.isIntersecting && offset && !more.disabled && load().catch(report), { root: $('#view'), rootMargin: '800px' }).observe(more);
  return { more, load, total: () => total };
}

/** With `ctx`, the button becomes pause while that playlist or album plays. */
const playButton = (onclick, ctx) => h('button', { class: 'btn big', 'data-ctx': ctx, onclick: () => (ctx && context() === ctx ? toggle() : onclick()) }, icon('play'), say('Слушать'));
function band(title, sub, images, ...actions) {
  const sleeve = h('div', { class: 'sleeve-art' });
  sleeve.innerHTML = RECORD;
  sleeve.append(art(images, true));
  const size = title.length <= 14 ? 'xl' : title.length <= 30 ? 'l' : '';
  return h('div', { class: 'head' }, sleeve,
    h('div', {}, h('h1', { class: size }, title), h('p', {}, sub), h('div', { class: 'actions' }, actions)));
}
const header = (item, sub, kind) =>
  band(item.name, sub, item.images, kind && playButton(() => play({ context_uri: item.uri }), item.uri), outside(item));

// ---------- pages ----------
const pages = {
  async home() {
    const wanted = [
      get('/me/player/recently-played?limit=20'), get('/me/top/tracks?limit=20&time_range=short_term'),
      get('/me/top/artists?limit=10'), get('/me/albums?limit=10'),
    ];
    const done = await Promise.allSettled(wanted);
    const expired = done.find((d) => d.reason?.status === 401);
    if (expired) throw expired.reason;
    if (done.every((d) => d.status === 'rejected')) throw done[0].reason;
    const [recent, top, artists, albums] = done.map((d) => d.value?.items || []);
    const played = uniq(recent.map((r) => r.track));
    const now = (list, i) => play({ uris: list.slice(i).map((t) => t.uri) });
    const songCards = (list) => list.map((t, i) => card({ name: t.name, images: t.album?.images }, names(t.artists), () => now(list, i)));
    return [
      top.length ? band(say('Топ месяца'), say`${songs(top.length)}, которые ты слушал чаще всего`, top[0].album?.images, playButton(() => now(top, 0))) : h('h1', {}, say('Главная')),
      played.length && shelf(say('Недавно играло'), songCards(played)),
      top.length && block(say('Твой топ'), h('div', { class: 'duo' }, trackList(top))),
      albums.length && shelf(say('Сохранённые альбомы'), albums.map((a) => albumCard(a.album))),
      artists.length && shelf(say('Любимые артисты'), artists.map(artistCard)),
      !done.some((d) => d.value?.items?.length) && empty(say('Пока пусто. Послушай что-нибудь или найди музыку через поиск.')),
    ];
  },
  async albums() {
    const grid = h('div', { class: 'grid', style: 'margin-top:24px' });
    const p = pager('/me/albums', (items) => grid.append(...items.map((i) => albumCard(i.album))));
    const count = await p.load();
    return [h('h1', {}, say('Мои альбомы')), count ? grid : empty(say('Здесь появятся альбомы, которые ты сохранишь в Spotify.')), p.more];
  },
  async tracks() {
    const all = [];
    const list = h('div', { style: 'margin-top:24px' });
    const start = (i) => ({ uris: all.slice(i, i + 50).map((t) => t.uri) });
    const p = pager('/me/tracks', (items) => {
      for (const { track, added_at } of items) if (track && (track.when = ago(added_at) || ' ')) {
        liked.set(track.uri, true);
        list.append(trackRow(track, all.push(track) - 1, start));
      }
    });
    await p.load();
    if (!all.length) return [h('h1', {}, say('Любимые треки')), empty(say('Любимых треков пока нет.'))];
    return [band(say('Любимые треки'), songs(p.total()), all[0].album?.images, playButton(() => play(start(0)))), columns(say('Альбом'), true), list, p.more];
  },
  async album(id) {
    const album = await get(`/albums/${id}`);
    const list = h('div');
    const p = pager(`/albums/${id}/tracks`, (items, from) => list.append(...items.map((t, i) =>
      trackRow(t, from + i, () => ({ context_uri: album.uri, offset: { uri: t.uri } }), album))));
    await p.load();
    return [header(album, `${names(album.artists)}, ${(album.release_date || '').slice(0, 4)}, ${songs(p.total())}`, true), columns(), list, p.more];
  },
  async playlist(id) {
    const playlist = await get(`/playlists/${id}`);
    const mine = canEdit(playlist);
    const list = h('div');
    let count = 0;
    const add = (t, when) => {
      t.when = when || ' ';
      const row = trackRow(t, count++, () => ({ context_uri: playlist.uri, offset: { uri: t.uri } }), undefined, { remove: mine && (async () => {
        if (await change(() => send('DELETE', `/playlists/${id}/items`, { items: [{ uri: t.uri }] }), say`Убрано из «${playlist.name}»`)) row.remove();
      }) });
      list.append(row);
    };
    const p = pager(`/playlists/${id}/items`, (items) => items.forEach((entry) => {
      const t = entry.item || entry.track;
      if (t) add(t, ago(entry.added_at));
    }));
    let note = null;
    try {
      await p.load();
    } catch (e) {
      if (e?.status !== 403 && e?.status !== 404) throw e;
      p.more.hidden = true;
      note = empty(say('Spotify не показывает приложениям треки этого плейлиста. Кнопка «Слушать» может его включить.'));
    }
    const sub = [playlist.owner?.display_name, p.total() ? songs(p.total()) : !note && say('пока пусто')].filter(Boolean).join(', ');
    const top = header(playlist, sub, true);
    if (mine) {
      top.querySelector('.actions').append(h('button', { class: 'btn alt', onclick: async () => {
        const name = await ask(say('Название плейлиста'), { value: playlist.name, ok: say('Сохранить') });
        if (name && await change(() => send('PUT', `/playlists/${id}`, { name }))) {
          await drawPlaylists();
          top.querySelector('h1').textContent = name;
        }
      } }, say('Переименовать')));
      if (playlist.owner?.id === me.id) top.querySelector('.actions').append(h('button', { class: 'btn alt', onclick: async () => {
        if (!(await ask(say`Удалить «${playlist.name}»?`, { text: say('Плейлист пропадёт из твоего Spotify на всех устройствах.'), ok: say('Удалить') }))) return;
        if (!(await change(() => send('DELETE', `/me/library?uris=${encodeURIComponent(playlist.uri)}`), say`«${playlist.name}» удалён`))) return;
        await drawPlaylists();
        go('home');
      } }, say('Удалить')));
    }
    return [top, !note && columns(say('Альбом'), true), note || list, p.more, mine && !note && picker(
      async (q) => (q ? (await get(`/search?type=track&limit=10&q=${encodeURIComponent(q)}`)).tracks.items : []),
      async (t) => {
        if (!(await addTo(playlist, t))) return false;
        if (p.more.hidden) add({ ...t }, say('сегодня'));
        return true;
      })];
  },
  async artist(id) {
    const [artist, albums] = await Promise.all([get(`/artists/${id}`), get(`/artists/${id}/albums?limit=10`)]);
    return [header(artist, say('Артист'), true), block(say('Альбомы и синглы'), h('div', { class: 'grid' }, albums.items.map(albumCard)))];
  },
  async search(q) {
    if (!q) return [h('h1', {}, say('Поиск')), empty(say('Напиши наверху трек, альбом или артиста.'))];
    const r = await get(`/search?type=track,album,artist,playlist&limit=10&q=${encodeURIComponent(q)}`);
    const list = (k) => (r[k]?.items || []).filter(Boolean);
    const found = [
      list('tracks').length && block(say('Треки'), h('div', { class: 'duo' }, trackList(list('tracks')))),
      list('artists').length && shelf(say('Артисты'), list('artists').map(artistCard)),
      list('albums').length && shelf(say('Альбомы'), list('albums').map(albumCard)),
      list('playlists').length && shelf(say('Плейлисты'), list('playlists').map(playlistCard)),
    ].filter(Boolean);
    return [h('h1', {}, q), ...(found.length ? found : [empty(say('Ничего не нашлось. Попробуй написать иначе.'))])];
  },
  async profile(period = 'short_term') {
    me ??= await get('/me');
    const [artists, top] = await Promise.all(['artists', 'tracks'].map((kind) => get(`/me/top/${kind}?limit=20&time_range=${period}`)));
    return [
      band(me.display_name || say('Мой профиль'), say`${myLists.filter((l) => l.owner?.id === me.id).length} своих плейлистов`, me.images, outside(me)),
      h('div', { class: 'choices' }, [['short_term', say('Месяц')], ['medium_term', say('Полгода')], ['long_term', say('Год')]].map(([value, label]) =>
        h('button', { class: 'btn alt', 'aria-pressed': String(value === period), onclick: () => go('profile', value, true) }, label))),
      artists.items.length && shelf(say('Чаще всего слушаешь'), artists.items.map(artistCard)),
      top.items.length ? block(say('Любимое за это время'), h('div', { class: 'duo' }, trackList(top.items))) : empty(say('За это время Spotify ещё ничего не посчитал.')),
    ];
  },
  async settings() {
    const keys = [[say('Пробел'), say('Играть или пауза')], ['Ctrl + F', say('Поиск')], [say('Ctrl + → и ←'), say('Следующий и предыдущий трек')], [say('Alt + ← и →'), say('Назад и вперёд по страницам')], [say('Правая кнопка мыши'), say('Действия с треком')]];
    return [h('h1', {}, say('Настройки')),
      block(say('Вид'), h('div', {},
        choice(say('Язык'), say('Krabplay откроется заново на выбранном языке'), 'lang', 'auto', [['auto', say('Как в Windows')], ['ru', 'Русский'], ['en', 'English']], () => location.reload()),
        choice(say('Тема'), say('Как в Windows, или всегда одна'), 'theme', 'auto', [['auto', say('Как в Windows')], ['light', say('Светлая')], ['dark', say('Тёмная')]]),
        choice(say('Панель справа'), say('Обложка, очередь и текст'), 'panel', 'on', [['on', say('Показывать')], ['off', say('Скрыть')]]),
        choice(say('Первая страница'), say('Что открывать при запуске'), 'start', 'auto', [['auto', say('Сам решай')], ['home', 'Spotify'], ['feed', say('Мои файлы')]]))),
      block(say('Воспроизведение моих файлов'), choice(say('Когда очередь закончилась'), say('Krabplay может подобрать похожее или остановиться'), 'autoplay', 'on',
        [['on', say('Играть похожее')], ['off', say('Остановиться')]], (v) => local('autoplay', v === 'on'))),
      block(say('Папки с музыкой'), h('div', {}, foldersList(), h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: addFolder }, say('Добавить папку'))))),
      block('Spotify', h('div', { class: 'setting' }, h('div', {}, signedIn ? say`Подключён${me?.display_name ? `: ${me.display_name}` : ''}` : say('Не подключён'),
        h('div', { class: 'sub' }, say('Данные входа хранит Windows, пароль Krabplay не видит'))),
        h('div', { class: 'choices' }, h('button', { class: 'btn alt', onclick: () => showLogin() }, signedIn ? say('Войти заново') : say('Подключить')),
          signedIn && h('button', { class: 'btn alt', onclick: () => go('devices') }, say('Где играть')),
          signedIn && h('button', { class: 'btn alt', onclick: logout }, say('Выйти'))))),
      block(say('Клавиши'), h('dl', { class: 'keys' }, keys.flatMap(([k, what]) => [h('dt', {}, k), h('dd', {}, what)]))),
      h('p', { class: 'empty' }, say('Krabplay не связан со Spotify AB. История прослушивания твоих файлов хранится только на этом компьютере.'))];
  },
  async devices() {
    const { devices } = await get('/me/player/devices');
    const list = devices.filter((d) => d.id && !d.is_restricted);
    return [h('h1', {}, say('Где играть')),
      h('p', { class: 'empty' }, say('Krabplay играет сам. Можно выбрать и другое устройство, на котором открыт Spotify.')),
      h('div', { class: 'actions' },
        list.map((d) => h('button', { class: d.is_active ? 'btn' : 'btn alt', onclick: async () => {
          chosenDevice = d.id === ownDevice ? null : d.id;
          sdk?.activateElement();
          await command('PUT', '/me/player', { device_ids: [d.id] });
          setTimeout(() => route.page === 'devices' && go('devices'), 900);
        } }, (d.id === ownDevice ? say('Этот компьютер, Krabplay') : d.name) + (d.is_active ? say(', сейчас') : ''))),
        h('button', { class: 'btn alt', onclick: () => go('devices') }, say('Обновить список')))];
  },
};

// ---------- links, menus and dialogs ----------
const goTo = (text, page, id) => h('button', { class: 'go', onclick: () => go(page, id) }, text);
/** Artist names; each one opens the artist's page when it is known. */
function artistLinks(item) {
  const list = item?.artists || [];
  return list.flatMap((a, i) => [i ? ', ' : null, a.id ? goTo(a.name, item.local ? 'myartist' : 'artist', a.id) : a.name]);
}
const albumLink = (item, album) => {
  const a = item?.album || album;
  return a?.id && a.name ? goTo(a.name, item.local ? 'myalbum' : 'album', a.id) : a?.name || '';
};

let menuAt = [0, 0];
/** Opens a small menu at the pointer. Items are [label, action] pairs. */
function menu(e, items) {
  e?.preventDefault();
  if (e) {
    const r = e.currentTarget.getBoundingClientRect();
    menuAt = e.type === 'contextmenu' || !e.target.closest('.more, #me') ? [e.clientX, e.clientY] : [r.right - 200, r.bottom + 4];
  }
  const box = $('#menu');
  if (box.matches(':popover-open')) box.hidePopover();
  box.replaceChildren(...items.filter(Boolean).map(([label, run]) => h('button', { onclick: () => { box.hidePopover(); run(); } }, label)));
  box.showPopover();
  box.style.left = `${Math.max(8, Math.min(menuAt[0], innerWidth - box.offsetWidth - 8))}px`;
  box.style.top = `${Math.max(8, Math.min(menuAt[1], innerHeight - box.offsetHeight - 8))}px`;
  box.firstChild?.focus();
}
/** Asks for a name, or for a plain yes when `value` is not given. Resolves to null on cancel. */
function ask(title, { value, text, ok = say('Готово') } = {}) {
  const box = $('#ask');
  const input = value !== undefined && h('input', { type: 'text', value, maxlength: 100, required: true, 'aria-label': title });
  return new Promise((done) => {
    box.replaceChildren(h('form', { method: 'dialog' }, h('h2', {}, title), text && h('p', { class: 'sub' }, text),
      input && h('div', { class: 'search' }, input),
      h('div', { class: 'actions' }, h('button', { class: 'btn', value: 'ok' }, ok), h('button', { class: 'btn alt', value: '', formnovalidate: true }, say('Отмена')))));
    box.returnValue = '';
    box.onclose = () => done(box.returnValue === 'ok' ? (input ? input.value.trim() : true) : null);
    box.showModal();
    if (input) input.select();
  });
}

// ---------- playlists and likes ----------
let me = null;
let myLists = []; // Spotify playlists from the sidebar
const canEdit = (list) => !!me && (list.owner?.id === me.id || list.collaborative);
const send = (method, path, body = null) => invoke('api', { method, path, body });
const liked = new Map(); // Spotify track uri -> liked, as far as we have asked

/** Runs a change in Spotify; an old sign-in is asked to renew its permissions. */
async function change(action, done) {
  try {
    if (!(await invoke('can_edit'))) {
      if (await ask(say('Нужно новое разрешение'), { text: say('Чтобы Krabplay мог менять плейлисты и лайки, войди в Spotify ещё раз.'), ok: say('Войти') })) showLogin();
      return false;
    }
    await action();
    if (done) toast(done);
    return true;
  } catch (e) {
    report(e);
    return false;
  }
}
async function newPlaylist(isLocal, track) {
  const name = await ask(say('Новый плейлист'), { value: isLocal ? say('Моя подборка') : say('Мой плейлист'), ok: say('Создать') });
  if (!name) return;
  if (isLocal) {
    try {
      const id = await invoke('local_playlist_create', { name });
      if (track) await invoke('local_playlist_add', { id, track: track.id });
      await loadLibrary();
      drawMyLists();
      go('mylist', id);
    } catch (e) {
      report(e);
    }
    return;
  }
  let made;
  const ok = await change(async () => {
    made = await send('POST', '/me/playlists', { name, public: false });
    if (track) await send('POST', `/playlists/${made.id}/items`, { uris: [track.uri] });
  });
  if (!ok) return;
  await drawPlaylists();
  go('playlist', made.id);
}
async function addTo(list, track) {
  if (!track.local) return change(() => send('POST', `/playlists/${list.id}/items`, { uris: [track.uri] }), say`Добавлено в «${list.name}»`);
  try {
    const added = await invoke('local_playlist_add', { id: list.id, track: track.id });
    await loadLibrary();
    toast(added ? say`Добавлено в «${list.name}»` : say`Этот трек уже есть в «${list.name}»`);
    return added;
  } catch (e) {
    report(e);
    return false;
  }
}
async function setLiked(track, on) {
  if (track.local) {
    try {
      await invoke('local_like', { id: track.id, liked: on });
      byId.get(track.id).liked = on;
    } catch (e) {
      return report(e);
    }
  } else if (await change(() => send(on ? 'PUT' : 'DELETE', `/me/library?uris=${encodeURIComponent(track.uri)}`))) {
    liked.set(track.uri, on);
  } else return;
  toast(on ? say('Добавлено в любимые') : say('Убрано из любимых'));
  drawDeck();
}
const isLiked = (t) => (t?.local ? !!byId.get(t.id)?.liked : liked.get(t?.uri));
async function checkLiked(track) {
  if (!track || track.local || !signedIn || !track.uri?.startsWith('spotify:track:') || liked.has(track.uri)) return;
  try {
    const [on] = await get(`/me/library/contains?uris=${encodeURIComponent(track.uri)}`);
    liked.set(track.uri, on);
    drawDeck();
  } catch { /* the heart simply stays empty */ }
}

function enqueue(track) {
  if (track.local) {
    if (source !== 'local') return playLocal([track.id]);
    local('enqueue', track.id);
  } else {
    if (source !== 'spotify' || !player?.item) return play({ uris: [track.uri] });
    command('POST', `/me/player/queue?uri=${encodeURIComponent(track.uri)}`).then(() => setTimeout(drawQueue, 800));
  }
  toast(say('Добавлено в очередь'));
}
async function trackMenu(e, track, options = {}) {
  e.preventDefault();
  const lists = track.local ? library.playlists : myLists.filter(canEdit);
  const [artist] = track.artists || [];
  const on = options.liked ?? isLiked(track);
  menu(e, [
    [say('Добавить в плейлист…'), () => menu(null, [
      [say('Новый плейлист'), () => newPlaylist(track.local, track)],
      ...lists.map((l) => [l.name, () => addTo(l, track)]),
    ])],
    [say('Добавить в очередь'), () => enqueue(track)],
    [on ? say('Убрать из любимых') : say('Добавить в любимые'), async () => {
      await setLiked(track, !on);
      if (['tracks', 'myliked'].includes(route.page)) go(route.page, route.id, true);
    }],
    options.remove && [say('Убрать из этого плейлиста'), options.remove],
    artist?.id && [say('Открыть артиста'), () => go(track.local ? 'myartist' : 'artist', artist.id)],
    track.album?.id && track.album.name && [say('Открыть альбом'), () => go(track.local ? 'myalbum' : 'album', track.album.id)],
  ]);
}

/** A search box that adds the tracks you pick to a playlist. */
function picker(find, add) {
  const results = h('div', { class: 'picks' });
  let timer;
  let turn = 0;
  const show = async (q) => {
    const mine = ++turn;
    try {
      const found = await find(q);
      if (mine !== turn) return;
      results.replaceChildren(...(found.length || !q ? found.map((t) => {
        const button = h('button', { class: 'btn alt', onclick: async () => {
          button.disabled = true;
          if (await add(t)) button.textContent = say('Добавлен');
          else button.disabled = false;
        } }, say('Добавить'));
        return h('div', { class: 'pick' }, art(t.album?.images), h('div', { class: 'cut' }, t.name, h('div', { class: 'sub cut' }, names(t.artists))), button);
      }) : [empty(say('Ничего не нашлось. Попробуй написать иначе.'))]));
    } catch (e) {
      if (mine === turn) report(e);
    }
  };
  const input = h('input', { type: 'search', placeholder: say('Название или артист'), 'aria-label': say('Найти трек для плейлиста'),
    oninput: (e) => { clearTimeout(timer); timer = setTimeout(show, 300, e.target.value.trim()); } });
  show('');
  return block(say('Добавить треки'), h('div', {}, h('div', { class: 'search' }, icon('search'), input), results));
}

const sideList = (page, id, name, image, uri) => h('button', { 'data-page': page + (id ?? ''), 'data-ctx': uri, onclick: () => go(page, id) },
  image, h('span', { class: 'cut' }, name), icon('bars'));
const heartTile = () => h('span', { class: 'tile' }, icon('heart'));
function drawMyLists() {
  $('#mylists').replaceChildren(
    library.tracks.length ? sideList('myliked', undefined, say('Любимые'), heartTile(), 'my:liked') : '',
    ...library.playlists.map((l) => sideList('mylist', l.id, l.name, art(l.tracks.length ? [{ url: coverUrl(l.tracks[0], 96) }] : null), `my:list:${l.id}`)));
  markPlaying();
}

// ---------- what is playing ----------
let localCtx = null;
const context = () => (source === 'local' ? localCtx : player?.context?.uri);
/** Marks the playing playlist in the sidebar and turns its big button into a pause. */
function markPlaying() {
  const uri = context();
  document.querySelectorAll('[data-ctx]').forEach((el) => {
    const on = !!uri && el.dataset.ctx === uri;
    el.classList.toggle('plays', on);
    if (el.matches('.btn')) el.replaceChildren(icon(on && player?.is_playing ? 'pause' : 'play'), on ? (player?.is_playing ? say('Пауза') : say('Продолжить')) : say('Слушать'));
  });
}

// ---------- lyrics of my own files ----------
let words = [];
const findWords = (item) => h('button', { class: 'btn alt', onclick: () =>
  invoke('open_link', { url: 'https://genius.com/search?q=' + encodeURIComponent(`${item.artists?.[0]?.name || ''} ${item.name}`.trim()) }).catch(report) }, say('Найти на Genius'));
let wordsFor;
async function drawLyrics() {
  const item = player?.item;
  const box = $('#lyrics');
  if (box.hidden || wordsFor === item?.uri) return;
  wordsFor = item?.uri;
  words = [];
  if (!item) return box.replaceChildren(empty(say('Включи трек из своих файлов.')));
  if (!item.local) return box.replaceChildren(empty(say('Spotify не даёт тексты другим приложениям. Их можно посмотреть в браузере.')), h('div', { class: 'actions' }, findWords(item), outside(item)));
  const found = await invoke('local_lyrics', { id: item.id }).catch(() => null);
  if (wordsFor !== item.uri) return;
  if (!found) return box.replaceChildren(empty(say('У этого файла нет текста. Положи рядом файл .lrc или .txt с таким же именем, и он появится здесь.')), h('div', { class: 'actions' }, findWords(item)));
  const stamp = /\[(\d+):(\d+(?:[.:]\d+)?)\]/g;
  const lines = found.split(/\r?\n/).flatMap((line) => {
    const text = line.replace(stamp, '').trim();
    const times = [...line.matchAll(stamp)].map((m) => (Number(m[1]) * 60 + Number(m[2].replace(':', '.'))) * 1000);
    return times.length ? times.map((at) => ({ at, text })) : /^\[\w+:.*\]$/.test(line.trim()) ? [] : [{ text }];
  });
  const timed = lines.some((l) => l.at !== undefined);
  if (timed) lines.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  box.replaceChildren(...lines.map((l) => {
    const el = l.at === undefined ? h('p', {}, l.text || '\u00a0') : h('button', { onclick: () => seekTo(l.at) }, l.text || '♪');
    if (l.at !== undefined) words.push({ at: l.at, el });
    return el;
  }));
}
function moveLyrics() {
  if (!words.length || $('#lyrics').hidden) return;
  const now = position() + 200;
  const line = words.findLast((w) => w.at <= now);
  if (!line || line.el.classList.contains('on')) return;
  words.forEach((w) => w.el.classList.toggle('on', w === line));
  line.el.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}
function seekTo(ms) {
  if (!player?.item) return;
  player.progress_ms = ms;
  playerAt = Date.now();
  act('seek', ms);
}
function showTab(name) {
  $('#queue-list').hidden = name !== 'next';
  $('#lyrics').hidden = name !== 'words';
  $('#tab-next').setAttribute('aria-pressed', name === 'next');
  $('#tab-words').setAttribute('aria-pressed', name === 'words');
  drawLyrics();
}

// ---------- settings ----------
const setting = (name, fallback) => localStorage.getItem(name) ?? fallback;
function applySettings() {
  const theme = setting('theme', 'auto');
  if (theme === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  $('#app').classList.toggle('noside', setting('panel', 'on') === 'off');
}
/** One row of choices; the chosen one is remembered on this computer. */
function choice(title, hint, name, fallback, options, after = applySettings) {
  const buttons = options.map(([value, label]) => h('button', { class: 'btn alt', 'aria-pressed': String(setting(name, fallback) === value), onclick: () => {
    localStorage.setItem(name, value);
    buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(options[i][0] === value)));
    after(value);
  } }, label));
  return h('div', { class: 'setting' }, h('div', {}, title, h('div', { class: 'sub' }, hint)), h('div', { class: 'choices' }, buttons));
}

// ---------- my files ----------
const LOCAL_PAGES = ['feed', 'mymusic', 'myalbums', 'myalbum', 'myartist', 'myliked', 'mylist'];
let library = { roots: [], tracks: [], playlists: [] };
let byId = new Map();

async function loadLibrary() {
  library = await invoke('local_library');
  byId = new Map(library.tracks.map((t) => [t.id, t]));
  missingArt.clear();
}
const albumKey = (t) => (t.album ? `${t.album.toLowerCase()}|${t.year}` : undefined);
/** Gives a local track the shape the shared player and lists expect. */
const toItem = (t, note) => ({
  local: true, id: t.id, uri: `local:${t.id}`, name: t.title, duration_ms: t.duration_ms, note,
  artists: [{ name: t.artist || say('Неизвестный артист'), id: t.artist || undefined }],
  album: { name: t.album, id: albumKey(t), images: [{ url: coverUrl(t.id, 544) }, { url: coverUrl(t.id, 96) }] },
});

async function playLocal(ids, index = 0, ctx = null) {
  localCtx = ctx;
  if (source === 'spotify') {
    if (signedIn && player?.is_playing) {
      await invoke('api', { method: 'PUT', path: '/me/player/pause', body: null }).catch(() => {});
    }
    useSource('local');
  }
  return invoke('local_play', { ids, index }).catch(report);
}
async function playMix() {
  const [mix] = await invoke('local_feed').catch(() => []);
  if (mix) return playLocal(mix.items.map((i) => i.id));
  toast(say('Сначала добавь папку с музыкой'));
}

/** Builds rows in portions as they scroll into view, so huge libraries stay light. */
function localList(items, ctx, options = () => undefined) {
  const box = h('div');
  const end = h('div', { style: 'height:1px' });
  const ids = items.map((t) => t.id);
  let shown = 0;
  const more = () => {
    end.before(...items.slice(shown, shown + 80).map((t, i) => trackRow(t, shown + i, (index) => ({ local: ids, index, ctx }), undefined, options(t))));
    shown += 80;
    if (shown >= items.length) watch.disconnect();
  };
  const watch = new IntersectionObserver((seen) => seen.some((s) => s.isIntersecting) && more(), { root: $('#view'), rootMargin: '900px' });
  box.append(end);
  more();
  if (shown < items.length) watch.observe(end);
  return box;
}

let scanning = false;
async function scan() {
  if (scanning) return;
  scanning = true;
  const before = library.tracks.map((t) => t.id).join();
  try {
    await invoke('local_scan');
    await loadLibrary();
    drawSide();
    if (library.tracks.map((t) => t.id).join() !== before && LOCAL_PAGES.includes(route.page)) go(route.page, route.id, true);
  } catch (e) {
    report(e);
  } finally {
    scanning = false;
    $('#scan').textContent = '';
  }
}
async function addFolder() {
  try {
    if (!(await invoke('local_add_folder'))) return;
    await loadLibrary();
    drawSide();
    go(LOCAL_PAGES.includes(route.page) || route.page === 'settings' ? route.page : 'mymusic', route.id, true);
    await scan();
    if (!library.tracks.length) toast(say('В этой папке нет музыки, которую Krabplay умеет играть'));
  } catch (e) {
    report(e);
  }
}
async function removeFolder(path) {
  try {
    await invoke('local_remove_folder', { path });
    await loadLibrary();
    drawSide();
    go(route.page, route.id, true);
    toast(say('Папка убрана из Krabplay. Сами файлы на месте'));
  } catch (e) {
    report(e);
  }
}
const foldersList = () => h('div', { class: 'folders' }, library.roots.map((path) => h('div', {}, h('span', { class: 'cut' }, path),
  h('button', { class: 'quiet', onclick: () => removeFolder(path) }, say('Убрать')))));
/** Tracks whose words match every word of the query. */
function findMine(q) {
  const wanted = q.toLowerCase().split(/\s+/).filter(Boolean);
  return library.tracks.filter((t) => {
    const hay = `${t.title} ${t.artist} ${t.album} ${t.genre}`.toLowerCase();
    return wanted.every((w) => hay.includes(w));
  });
}
const noMusic = () => [
  empty(library.roots.length
    ? say('В добавленных папках пока нет музыки. Подходят mp3, flac, ogg, wav, m4a, aac и aiff.')
    : say('Выбери папку с музыкой. Krabplay только читает файлы и ничего в них не меняет.')),
  h('button', { class: 'btn', onclick: addFolder }, say('Добавить папку')),
];

/** Groups the library into albums. Tracks without an album are left out. */
function albumsOf(tracks) {
  const map = new Map();
  for (const t of tracks) {
    if (!t.album) continue;
    const id = albumKey(t);
    if (!map.has(id)) map.set(id, { id, name: t.album, year: t.year, tracks: [] });
    map.get(id).tracks.push(t);
  }
  return [...map.values()].map((a) => {
    const artists = new Set(a.tracks.map((t) => t.artist));
    a.tracks.sort((x, y) => x.track_no - y.track_no);
    return { ...a, artist: artists.size === 1 ? [...artists][0] : say('Разные артисты'), images: [{ url: coverUrl(a.tracks[0].id, 544) }] };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

Object.assign(pages, {
  async feed() {
    if (!library.tracks.length) return [h('h1', {}, say('Для тебя')), ...noMusic()];
    const [mix, ...rest] = (await invoke('local_feed')).map((s) => ({
      title: translate(s.title), items: s.items.filter((i) => byId.has(i.id)).map((i) => toItem(byId.get(i.id), translate(i.reason))),
    }));
    if (!mix) return [h('h1', {}, say('Для тебя')), empty(say('Файлы нашлись, но прочитать их не получилось.'))];
    const start = (items, index) => playLocal(items.map((t) => t.id), index);
    return [
      band(mix.title, say('Подобрано по тому, что ты дослушиваешь и что пропускаешь'), mix.items[0].album.images, playButton(() => start(mix.items, 0))),
      columns(say('Почему здесь')), localList(mix.items),
      ...rest.map((s) => shelf(s.title, s.items.map((t, i) =>
        card({ name: t.name, images: t.album.images }, `${names(t.artists)}. ${t.note}`, () => start(s.items, i))))),
    ];
  },
  async mymusic(q = '') {
    if (!library.roots.length) return [h('h1', {}, say('Вся музыка')), ...noMusic()];
    const found = findMine(q);
    return [
      h('div', { class: 'pagehead' }, h('h1', {}, q || say('Вся музыка')),
        h('button', { class: 'btn', onclick: addFolder }, say('Добавить папку')),
        h('button', { class: 'btn alt', onclick: scan }, say('Обновить'))),
      !q && foldersList(),
      ...(found.length ? [columns(), localList(found.map((t) => toItem(t)))]
        : [empty(q ? say('Ничего не нашлось. Попробуй написать иначе.') : say('Музыки пока нет.'))]),
    ];
  },
  async myliked() {
    const items = library.tracks.filter((t) => t.liked).map((t) => toItem(t));
    if (!items.length) return [h('h1', {}, say('Любимые')), empty(say('Нажми на сердечко внизу, когда играет твой файл, и он появится здесь.'))];
    return [band(say('Любимые'), songs(items.length), items[0].album.images, playButton(() => playLocal(items.map((t) => t.id), 0, 'my:liked'), 'my:liked')), columns(), localList(items, 'my:liked')];
  },
  async myartist(name) {
    const tracks = library.tracks.filter((t) => t.artist === name);
    if (!tracks.length) return [empty(say('Этого артиста больше нет в твоих папках.'))];
    const items = tracks.map((t) => toItem(t));
    const albums = albumsOf(tracks);
    const ctx = `my:artist:${name}`;
    return [band(name, songs(items.length), items[0].album.images, playButton(() => playLocal(items.map((t) => t.id), 0, ctx), ctx)),
      columns(), localList(items, ctx), albums.length && shelf(say('Альбомы'), albums.map((a) => card(a, a.year || '', () => go('myalbum', a.id))))];
  },
  async mylist(id) {
    const list = library.playlists.find((l) => l.id === id);
    if (!list) return [empty(say('Этого плейлиста больше нет.'))];
    const items = list.tracks.filter((t) => byId.has(t)).map((t) => toItem(byId.get(t)));
    const ctx = `my:list:${id}`;
    const again = async () => {
      await loadLibrary();
      drawMyLists();
      if (route.page === 'mylist' && route.id === id) go('mylist', id, true);
    };
    const edit = (command, args) => invoke(command, args).then(again).catch(report);
    return [
      band(list.name, items.length ? songs(items.length) : say('Пока пусто. Выбери треки ниже'), items[0]?.album.images,
        items.length > 0 && playButton(() => playLocal(items.map((t) => t.id), 0, ctx), ctx),
        h('button', { class: 'btn alt', onclick: async () => {
          const name = await ask(say('Название плейлиста'), { value: list.name, ok: say('Сохранить') });
          if (name) edit('local_playlist_rename', { id, name });
        } }, say('Переименовать')),
        h('button', { class: 'btn alt', onclick: async () => {
          if (!(await ask(say`Удалить «${list.name}»?`, { text: say('Плейлист не восстановить. Сами файлы останутся на месте.'), ok: say('Удалить') }))) return;
          await edit('local_playlist_delete', { id });
          go('mymusic');
        } }, say('Удалить'))),
      items.length > 0 && columns(),
      localList(items, ctx, (t) => ({ remove: () => edit('local_playlist_remove', { id, track: t.id }) })),
      library.tracks.length ? picker(async (q) => findMine(q).filter((t) => !library.playlists.find((l) => l.id === id)?.tracks.includes(t.id)).slice(0, q ? 20 : 6).map((t) => toItem(t)),
        async (t) => {
          const added = await addTo(list, t);
          drawMyLists();
          if (added && !items.some((i) => i.id === t.id)) {
            items.push(t);
            $('#view .head p').textContent = songs(items.length);
            const rows = document.querySelectorAll('#view .row');
            const row = trackRow(t, items.length - 1, (index) => ({ local: items.map((i) => i.id), index, ctx }), undefined, { remove: () => edit('local_playlist_remove', { id, track: t.id }) });
            if (rows.length) rows[rows.length - 1].after(row);
            else $('#view .head').after(row);
          }
          return added;
        }) : h('div', {}, noMusic()),
    ];
  },
  async myalbums() {
    const albums = albumsOf(library.tracks);
    if (!library.tracks.length) return [h('h1', {}, say('Альбомы')), ...noMusic()];
    return [h('h1', {}, say('Альбомы')), albums.length
      ? h('div', { class: 'grid', style: 'margin-top:24px' }, albums.map((a) => card(a, a.artist, () => go('myalbum', a.id))))
      : empty(say('В тегах твоих файлов не указаны альбомы.'))];
  },
  async myalbum(id) {
    const album = albumsOf(library.tracks).find((a) => a.id === id);
    if (!album) return [empty(say('Этого альбома больше нет в твоих папках.'))];
    const items = album.tracks.map((t) => toItem(t));
    const top = header(album, [album.artist, album.year || ''].filter(Boolean).join(', '), false);
    top.querySelector('.actions').append(playButton(() => playLocal(items.map((t) => t.id), 0, `my:album:${id}`), `my:album:${id}`));
    return [top, columns(), localList(items, `my:album:${id}`)];
  },
});

function likeButton() {
  const track = player?.item;
  if (!track || (!track.local && track.type === 'episode')) return '';
  const on = !!isLiked(track);
  return ic('heart', on ? say('Убрать из любимых') : say('Добавить в любимые'), () => setLiked(track, !on), on ? 'liked' : '', String(on));
}

function onLocalState(s) {
  if (source !== 'local') return;
  const known = (id) => byId.get(id);
  player = {
    item: known(s.id) ? toItem(known(s.id)) : null, progress_ms: s.position_ms, is_playing: s.playing,
    shuffle_state: s.shuffle, repeat_state: s.repeat,
    device: { volume_percent: Math.round(s.volume * 100), supports_volume: true },
    next: s.next.map(known).filter(Boolean).map((t) => toItem(t)),
  };
  playerAt = Date.now();
  drawDeck();
  const key = `${s.id}:${s.next.join()}`;
  if (key !== queueFor) {
    queueFor = key;
    drawQueue();
  }
}

let route = {};
const trail = [];
let at = -1;
function travel(step) {
  const to = trail[at + step];
  if (!to) return;
  at += step;
  go(to.page, to.id, true, true);
}
function drawTop() {
  $('#back').disabled = at <= 0;
  $('#forward').disabled = at >= trail.length - 1;
  const box = $('#find');
  box.placeholder = searchesLocal() ? say('Поиск в моих файлах') : say('Поиск в Spotify');
  if (document.activeElement !== box) box.value = ['search', 'mymusic'].includes(route.page) ? route.id || '' : '';
}
const searchesLocal = () => !signedIn || LOCAL_PAGES.includes(route.page);
function markPage() {
  const { page, id } = route;
  document.querySelectorAll('[data-page]').forEach((b) =>
    (b.dataset.page === page || (id !== undefined && b.dataset.page === page + id) ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
}
/** `still` skips the entrance: pages opened from the keyboard appear at once. */
async function go(page, id, still = false, moved = false) {
  if (!moved) {
    // Typing in the search box updates one history step instead of adding many.
    if (!(still && route.page === page)) at++;
    trail.splice(at, trail.length, { page, id });
  }
  const same = still && route.page === page && route.id === id;
  const mine = (route = { page, id });
  drawTop();
  // Opening Spotify shows what plays there, unless local music is on.
  if (![...LOCAL_PAGES, 'settings'].includes(page) && signedIn && source === 'local' && !player?.is_playing) {
    useSource('spotify');
    schedule(0);
  }
  const view = $('#view');
  markPage();
  view.classList.remove('enter');
  if (!still) view.replaceChildren(empty(say('Загружаю…')));
  try {
    const parts = await pages[page](id);
    if (mine !== route) return;
    const top = same ? view.scrollTop : 0;
    view.replaceChildren(...parts.filter(Boolean));
    view.classList.toggle('enter', !still);
    view.scrollTop = top;
    markPlaying();
  } catch (e) {
    if (mine !== route) return;
    if (e?.status === 401) {
      signedIn = false;
      return showLogin(say('Вход устарел. Войди ещё раз'));
    }
    view.replaceChildren(empty(explain(e)), h('button', { class: 'btn', onclick: () => go(page, id) }, say('Попробовать снова')));
  }
}

async function drawPlaylists() {
  try {
    const [profile, lists] = await Promise.all([me ?? get('/me'), get('/me/playlists?limit=50')]);
    me = profile;
    myLists = lists.items.filter(Boolean);
    $('#playlists').replaceChildren(
      sideList('tracks', undefined, say('Любимые треки'), heartTile()),
      ...myLists.map((p) => sideList('playlist', p.id, p.name, art(p.images), p.uri)));
    markPage();
    markPlaying();
    drawMe();
  } catch (e) {
    report(e);
  }
}
function drawMe() {
  const image = signedIn && me?.images?.length;
  $('#me').replaceChildren(image ? art(me.images) : h('span', {}, ((signedIn && me?.display_name) || 'R')[0].toUpperCase()));
}

// ---------- start ----------
const RECORD = `<svg viewBox="-310 -310 620 620"><circle r="310" fill="#070708"/><g fill="none" stroke="#3a3a3f" stroke-width="1.5"><circle r="292"/><circle r="284"/><circle r="262"/><circle r="254"/><circle r="246"/><circle r="219"/><circle r="211"/><circle r="190"/><circle r="182"/><circle r="174"/><circle r="166"/></g><circle r="112" fill="#f3b9cb"/><path d="M0-112A112 112 0 0 1 0 112z" fill="#ededef"/><circle r="12" fill="#b0124a"/></svg>`;

async function showLogin(error = '') {
  running = false;
  clearTimeout(pollTimer);
  const info = await invoke('account');
  const input = h('input', { type: 'text', id: 'cid', placeholder: say('32 символа'), value: info.client_id || '', autocomplete: 'off', spellcheck: 'false' });
  const err = h('p', { class: 'err', role: 'alert' }, error);
  const button = h('button', { class: 'btn', type: 'submit' }, say('Войти'));
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    button.disabled = true;
    err.textContent = '';
    button.textContent = say('Жду браузер');
    $('#login').classList.add('waiting');
    try {
      await invoke('login', { id: input.value });
      signedIn = true;
      me = null;
      stopSdk();
      enter('home');
    } catch (x) {
      err.textContent = explain(x);
    } finally {
      button.disabled = false;
      button.textContent = say('Войти');
      $('#login').classList.remove('waiting');
    }
  } }, h('label', { for: 'cid' }, 'Client ID'), h('div', { class: 'entry' }, h('div', { class: 'search' }, input), button), err,
    h('button', { class: 'link', type: 'button', onclick: () => enter(signedIn ? 'home' : 'feed') }, signedIn ? say('Вернуться без входа') : say('Слушать свои файлы без Spotify')));
  const copy = h('button', { class: 'link', onclick: async () => {
    try {
      await navigator.clipboard.writeText(info.redirect);
      copy.textContent = say('Скопировано');
      setTimeout(() => { copy.textContent = say('Скопировать'); }, 2000);
    } catch {
      toast(say('Не получилось скопировать. Выдели адрес и нажми Ctrl+C'));
    }
  } }, say('Скопировать'));
  const brand = $('#side .brand').cloneNode(true);
  const record = h('div', { class: 'record', 'aria-hidden': 'true' });
  record.innerHTML = RECORD;
  $('#login').replaceChildren(h('div', { class: 'cover' }, brand, h('div', { class: 'body' },
    h('h1', {}, say('Подключи свой Spotify')),
    h('p', { class: 'sub' }, say('Нужен Premium. Настроить надо один раз, дальше Krabplay откроется сразу. Пароль вводится только на сайте Spotify.')),
    h('ol', {},
      h('li', {}, h('span', {}, say('Создай приложение и отметь Web API')), h('button', { class: 'link', onclick: () => invoke('open_link', { url: 'https://developer.spotify.com/dashboard' }).catch(report) }, say('Открыть панель'))),
      h('li', {}, h('span', {}, say('Вставь туда этот Redirect URI'), h('code', {}, info.redirect)), copy),
      h('li', {}, h('span', {}, say('Вставь сюда Client ID, а Client Secret не нужен')))),
    form)), record);
  $('#app').hidden = true;
  $('#login').hidden = false;
}
function drawSide() {
  $('#spotify-on').hidden = !signedIn;
  $('#connect').hidden = signedIn;
  const some = library.roots.length > 0;
  $('#local-on').hidden = !some;
  $('#add-music').hidden = some;
  drawMyLists();
  markPage();
  drawMe();
}
function enter(page) {
  $('#login').hidden = true;
  $('#app').hidden = false;
  running = true;
  drawSide();
  drawDeck();
  go(page);
  if (signedIn) {
    drawPlaylists();
    startSdk();
  }
  schedule(0);
}

$('#nav').append(...[['home', say('Главная'), 'home'], ['albums', say('Мои альбомы'), 'albums']].map(([page, label, pic]) =>
  h('button', { 'data-page': page, onclick: () => go(page) }, icon(pic), label)));
$('#local-nav').append(...[['feed', say('Для тебя'), 'feed'], ['mymusic', say('Вся музыка'), 'tracks'], ['myalbums', say('Альбомы'), 'albums']].map(([page, label, pic]) =>
  h('button', { 'data-page': page, onclick: () => go(page) }, icon(pic), label)));
$('#new-list').append(icon('plus'));
$('#new-list').onclick = () => newPlaylist(false);
$('#new-mylist').append(icon('plus'));
$('#new-mylist').onclick = () => newPlaylist(true);
$('#add-music').onclick = addFolder;
$('#tab-next').onclick = () => showTab('next');
$('#tab-words').onclick = () => showTab('words');
$('#me').onclick = (e) => menu(e, [
  signedIn && [say('Профиль'), () => go('profile')],
  [say('Настройки'), () => go('settings')],
  signedIn ? [say('Выйти из Spotify'), logout] : [say('Подключить Spotify'), () => showLogin()],
]);
applySettings();
$('#back').append(icon('back'));
$('#forward').append(icon('forward'));
$('#find').before(icon('search'));
$('#back').onclick = () => travel(-1);
$('#forward').onclick = () => travel(1);
let typing;
$('#find').addEventListener('input', (e) => {
  clearTimeout(typing);
  typing = setTimeout(() => {
    const q = e.target.value.trim();
    if (searchesLocal()) go('mymusic', q || undefined, true);
    else go(q ? 'search' : 'home', q || undefined, true);
  }, 300);
});
$('#connect').onclick = () => showLogin();
$('#sound button').onclick = () => showLogin(say('Войди ещё раз: нужно новое разрешение на звук'));
async function logout() {
  if (!(await ask(say('Выйти из Spotify?'), { text: say('Твои файлы и плейлисты из них останутся.'), ok: say('Выйти') }))) return;
  try {
    await invoke('logout');
    signedIn = false;
    me = null;
    myLists = [];
    liked.clear();
    stopSdk();
    useSource('local');
    drawSide();
    go('feed');
  } catch (e) {
    report(e);
  }
}
$('#seek').addEventListener('input', () => { seeking = true; tick(); });
$('#seek').addEventListener('change', (e) => {
  seeking = false;
  seekTo(Number(e.target.value));
});
document.addEventListener('keydown', (e) => {
  if (!running || document.querySelector('dialog[open]')) return;
  const typingNow = e.target.closest('input[type=text], input[type=search]');
  if (!typingNow && e.ctrlKey && ['ArrowRight', 'ArrowLeft'].includes(e.code)) { e.preventDefault(); act(e.code === 'ArrowRight' ? 'next' : 'previous'); }
  else if (e.altKey && ['ArrowRight', 'ArrowLeft'].includes(e.code)) { e.preventDefault(); travel(e.code === 'ArrowRight' ? 1 : -1); }
  else if (e.ctrlKey && e.code === 'KeyF') { e.preventDefault(); $('#find').select(); }
  else if (e.code === 'Space' && !e.target.closest('input, button')) { e.preventDefault(); toggle(); }
});
addEventListener('pagehide', () => sdk?.disconnect());
document.addEventListener('visibilitychange', () => { if (running && !document.hidden) schedule(0); });
setInterval(() => {
  if (!running || document.hidden) return;
  tick();
  if (source === 'spotify' && player?.is_playing && player.item && position() >= player.item.duration_ms) {
    player.is_playing = false; // stops this check until the next poll
    schedule(700);
  }
}, 500);

await listen('local-state', (e) => onLocalState(e.payload));
await listen('local-error', (e) => toast(translate(e.payload)));
await listen('local-scan', ({ payload: { done, total } }) => { $('#scan').textContent = total ? say`Читаю музыку: ${done} из ${total}` : ''; });
signedIn = (await invoke('account')).signed_in;
await loadLibrary().catch(report);
await local('volume', Number(localStorage.getItem('volume') ?? 70) / 100);
const hasMusic = library.roots.length > 0;
await local('autoplay', setting('autoplay', 'on') === 'on');
const first = setting('start', 'auto');
if (hasMusic || signedIn) enter(!signedIn || first === 'feed' ? 'feed' : 'home');
else showLogin();
if (hasMusic) scan();

/*
 * Sol music — 웹(PWA) 버전.
 *
 * 브라우저에서 실제로 도는 것만 씁니다. 각 엔드포인트는 CORS 응답을 직접 확인했습니다.
 *   차트  : r.jina.ai 로 읽은 벅스 실시간 차트 (Access-Control-Allow-Origin 반사 확인)
 *   검색  : itunes.apple.com/search (Access-Control-Allow-Origin: *)
 *   가사  : lrclib.net/api/search (Access-Control-Allow-Origin: *)
 *   재생  : itunes 미리듣기 m4a (audio-ssl.itunes.apple.com, ACAO *, 206 Range 확인)
 *
 * 브라우저는 YouTube 스트림을 읽을 수 없어(CORS·POST 불가) 웹 버전은 공식 30초 미리듣기로
 * 재생합니다. 전체 재생은 Android 앱에서 이뤄집니다. 화면에도 그렇게 표시합니다.
 */
'use strict';

// If anything throws before the first paint, say so on the page instead of leaving it blank.
window.addEventListener('error', (e) => {
  const screen = document.getElementById('screen');
  if (screen && screen.innerHTML.length === 0) {
    screen.innerHTML = '<div class="empty">화면을 그리지 못했어요: ' + (e.message || 'script error') + '</div>';
  }
});
window.addEventListener('unhandledrejection', (e) => {
  const screen = document.getElementById('screen');
  if (screen && screen.innerHTML.length === 0) {
    screen.innerHTML = '<div class="empty">화면을 그리지 못했어요: ' + ((e.reason && e.reason.message) || e.reason) + '</div>';
  }
});

const ENDPOINTS = {
  chartMirror: 'https://r.jina.ai/https://music.bugs.co.kr/chart',
  itunes: 'https://itunes.apple.com/search',
  lrclib: 'https://lrclib.net/api/search',
  seed: 'data/seed-chart.json',
  youtubeSearch: 'https://music.youtube.com/search?q='
};

const MOODS = ['드라이브', '신나는', '집중', '운동'];
const MOOD_WORDS = {
  '드라이브': ['드라이브', '밤', '새벽', '여행', '바다', '하늘', 'city', 'citypop', '시티팝', 'road', 'drive', 'sunset', '노을', '바람', '여름밤'],
  '신나는': ['신나', '파티', 'party', 'dance', '댄스', 'club', '펑크', 'funk', 'disco', '디스코', 'boost', 'up', 'happy', '해피', '점프', 'jump', 'twice'],
  '집중': ['집중', 'focus', 'study', '공부', '카페', '잔잔', '피아노', 'piano', 'lofi', 'lo-fi', 'ambient', 'inst', '연주', '명상', 'rain', '비', 'moon', '달'],
  '운동': ['운동', 'workout', 'power', 'energy', 'run', 'gym', '힙합', 'hip', 'rap', '랩', 'trap', 'bass', '베이스', 'hard', 'fire', '불', 'fight']
};

const LS_LIB = 'solmusic.library.v1';
const LS_CHART = 'solmusic.chart.v1';
const LS_TAB = 'solmusic.tab.v1';

const state = {
  tab: 'home',
  chart: [],
  chartAt: 0,
  chartSource: '',
  chartError: '',
  queue: [],
  index: -1,
  kind: '',
  source: '',
  playing: false,
  preparing: false,
  mood: '드라이브',
  moodNote: '',
  search: { q: '', items: [], busy: false, error: '', ran: false },
  library: { playlists: [{ id: 'pl1', name: '내 목록', tracks: [] }] },
  openPlaylist: 'pl1',
  lyrics: null,
  lyricKey: '',
  lyricLines: [],
  lyricIndex: -1,
  dragging: false,
  lyricsOpen: true
};

const el = (id) => document.getElementById(id);
const audio = el('audio');

// ---------- helpers ----------
function $(sel, root) { return (root || document).querySelector(sel); }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fold(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, '').trim();
}
function fmt(ms) {
  if (!isFinite(ms) || ms < 0) ms = 0;
  const total = Math.floor(ms / 1000);
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
}
function toast(msg) {
  const t = el('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, 2200);
}
function hash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}
function keyOf(t) { return fold(t.title) + '|' + fold(t.artist); }

// ---------- chart ----------
function parseBugsMarkdown(md) {
  const out = [];
  const lines = String(md || '').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length < 20 || line[0] !== '|') continue;
    const rankM = line.match(/\*\*(\d+)\*\*/);
    if (!rankM) continue;
    const cells = line.split('|');
    if (cells.length < 8) continue;
    const imgM = line.match(/!\[[^\]]*\]\((https?:\/\/image\.bugsm\.co\.kr[^)]+?)\)/);
    const artistM = line.match(/\[([^\]]+)\]\(https?:\/\/music\.bugs\.co\.kr\/artist\//);
    const albumM = line.match(/\[([^\]]+)\]\(https?:\/\/music\.bugs\.co\.kr\/album\//);
    const trackM = line.match(/https?:\/\/music\.bugs\.co\.kr\/track\/(\d+)/);
    const title = cleanCell(cells[5]);
    if (!title) continue;
    out.push({
      rank: parseInt(rankM[1], 10),
      title,
      artist: artistM ? artistM[1] : cleanCell(cells[6]),
      album: albumM ? albumM[1] : cleanCell(cells[7]),
      art: imgM ? upscale(imgM[1]) : '',
      trackId: trackM ? trackM[1] : '',
      preview: '',
      videoId: '',
      duration: 0
    });
  }
  return out;
}
function cleanCell(c) {
  let s = String(c || '').trim();
  const m = s.match(/^\[([^\]]+)\]\(.*\)$/);
  if (m) s = m[1];
  return s.replace(/\*\*/g, '').trim();
}
function upscale(url) {
  return String(url || '')
    .replace('/album/images/50/', '/album/images/500/')
    .replace('/album/images/75/', '/album/images/500/')
    .replace('/album/images/100/', '/album/images/500/')
    .replace('100x100bb', '600x600bb');
}

async function loadSeedChart() {
  try {
    const r = await fetch(ENDPOINTS.seed, { cache: 'force-cache' });
    if (!r.ok) return [];
    const json = await r.json();
    // The seed carries the same shape the app writes: { fetchedAt, source, tracks }.
    return Array.isArray(json) ? json : (json.tracks || []);
  } catch (e) {
    return [];
  }
}

async function refreshChart(force) {
  const saved = readJson(LS_CHART);
  if (saved && saved.tracks && saved.tracks.length && !force) {
    state.chart = saved.tracks;
    state.chartAt = saved.at || 0;
    state.chartSource = saved.source || '';
  }
  if (saved && saved.tracks && saved.tracks.length && !force
      && Date.now() - (saved.at || 0) < 10 * 60 * 1000) {
    render();
    return;
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    const res = await fetch(ENDPOINTS.chartMirror, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const rows = parseBugsMarkdown(await res.text());
    if (rows.length < 10) throw new Error('곡 ' + rows.length + '개');
    state.chart = rows;
    state.chartAt = Date.now();
    state.chartSource = '벅스 실시간 차트';
    state.chartError = '';
    writeJson(LS_CHART, { at: state.chartAt, source: state.chartSource, tracks: rows });
  } catch (e) {
    state.chartError = '차트를 새로 받지 못했어요 (' + (e.message || e) + ')';
    if (!state.chart.length) {
      const seed = await loadSeedChart();
      if (seed.length) {
        state.chart = seed;
        state.chartSource = '저장된 차트';
        state.chartAt = saved ? saved.at || 0 : 0;
      }
    }
  }
  render();
}

// ---------- iTunes ----------
async function itunesSearch(term, limit) {
  const url = ENDPOINTS.itunes + '?term=' + encodeURIComponent(term)
    + '&media=music&entity=song&limit=' + (limit || 6);
  let res = null;
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(url, { cache: 'no-store' });
      if (res.ok) break;
      lastError = new Error('iTunes HTTP ' + res.status);
    } catch (e) {
      lastError = e;
    }
    res = null;
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!res || !res.ok) throw lastError || new Error('iTunes 연결 실패');
  const json = await res.json();
  return (json.results || [])
    .filter((r) => !r.kind || r.kind === 'song')
    .map((r) => ({
      title: r.trackName || '',
      artist: r.artistName || '',
      album: r.collectionName || '',
      art: upscale(r.artworkUrl100 || ''),
      preview: r.previewUrl || '',
      genre: r.primaryGenreName || '',
      duration: Math.round((r.trackTimeMillis || 0) / 1000),
      rank: 0,
      trackId: '',
      videoId: ''
    }))
    .filter((t) => t.title);
}

function matchScore(want, got) {
  const t = fold(want.title), a = fold(want.artist);
  const gt = fold(got.title), ga = fold(got.artist);
  let score = 0;
  if (t && gt) {
    if (gt === t) score += 60;
    else if (gt.includes(t)) score += 45;
    else if (t.includes(gt)) score += 30;
  }
  if (a && ga && (ga.includes(a) || a.includes(ga))) score += 25;
  return score;
}

async function resolvePreview(track) {
  if (track.preview) return track;
  const q = (track.artist ? track.artist.replace(/\(.*?\)/g, ' ') + ' ' : '')
    + track.title.replace(/\(.*?\)/g, ' ');
  const rows = await itunesSearch(q.trim(), 6);
  if (!rows.length) return null;
  let best = rows[0];
  let bestScore = -1;
  rows.forEach((r) => {
    const s = matchScore(track, r);
    if (s > bestScore) { bestScore = s; best = r; }
  });
  track.preview = best.preview;
  if (!track.genre && best.genre) track.genre = best.genre;
  if (!track.art && best.art) track.art = best.art;
  if (!track.duration) track.duration = best.duration;
  track.album = track.album || best.album;
  return best.preview ? track : null;
}


// ---------- Auto AI EQ (Web Audio) ----------
// Ten peaking biquads on the <audio> element's own graph. The element is only routed through
// Web Audio after the preview URL has answered a real CORS request: a tainted element would
// play silence, and silence is worse than no EQ.
const EQ_HZ = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const EQ_CURVES = {
  '기본': [0.5, 0.5, 0.5, 0.2, 0, 0.2, 0.4, 0.6, 0.8, 1.0],
  '발라드 · 어쿠스틱': [-1.0, -0.8, -0.2, -0.8, 0.2, 1.2, 2.0, 1.6, 1.0, 0.4],
  '힙합 · R&B': [3.0, 2.6, 1.8, 0.6, -0.6, -0.4, 0.4, 1.0, 1.6, 2.0],
  '댄스 · 일렉': [2.6, 2.2, 1.4, 0.4, 0, 0.2, 0.8, 1.6, 2.2, 2.6],
  '록 · 밴드': [0.6, 1.0, 1.2, 0.8, 0.6, 0.8, 1.6, 2.0, 1.2, 0.4],
  '드라이브 · 팝': [1.6, 1.4, 0.8, -0.2, -0.4, 0.4, 1.2, 1.8, 2.0, 2.2],
  '재즈 · 클래식': [-0.4, -0.3, 0, 0.2, 0.4, 0.4, 0.2, 0, 0.2, 0.6]
};
const EQ_WORDS = {
  '발라드 · 어쿠스틱': ['발라드','ballad','사랑','이별','그리움','보고싶','눈물','아이유','iu','태연','taeyeon','성시경','박효신','김동률','백예린','10cm','거미','임영웅','폴킴','어쿠스틱','acoustic'],
  '힙합 · R&B': ['힙합','hiphop','hip-hop','r&b','rnb','랩','rap','trap','트랩','지코','zico','빈지노','박재범','crush','크러쉬','dean','딘','loco','비와이','bewhy','식케이','sik-k','그루비룸','코드 쿤스트','기리보이','창모'],
  '댄스 · 일렉': ['댄스','dance','클럽','club','edm','house','techno','일렉','electro','디스코','disco','파티','party','dj','aespa','에스파','itzy','있지','nmiix','르세라핌','le sserafim','ive','아이브'],
  '록 · 밴드': ['록','rock','밴드','band','기타','국카스텐','넬','nell','잔나비','jannabi','새소년','혁오','hyukoh','데이브레이크','daybreak','부활','서태지','day6','데이식스','cnblue'],
  '드라이브 · 팝': ['드라이브','drive','밤','새벽','여행','바다','하늘','city','citypop','시티팝','노을','sunset','road','pop','팝'],
  '재즈 · 클래식': ['재즈','jazz','클래식','classical','오케스트라','orchestra','피아노','piano','쇼팽','chopin','베토벤','beethoven','첼로','cello','바이올린','violin','소나타','sonata','연주곡','inst']
};
const eqState = { on: true, ctx: null, node: null, filters: [], genre: '기본', active: false, built: false, error: '', corsOk: false };

function eqClassify(track, hint) {
  const g = String(hint || '').toLowerCase();
  if (g) {
    if (g.includes('hip') || g.includes('rap') || g.includes('r&b') || g.includes('soul')) return '힙합 · R&B';
    if (g.includes('dance') || g.includes('electronic') || g.includes('house') || g.includes('techno')) return '댄스 · 일렉';
    if (g.includes('rock') || g.includes('metal') || g.includes('punk')) return '록 · 밴드';
    if (g.includes('ballad') || g.includes('acoustic') || g.includes('folk')) return '발라드 · 어쿠스틱';
    if (g.includes('jazz') || g.includes('classical') || g.includes('instrumental')) return '재즈 · 클래식';
    if (g.includes('pop')) return '드라이브 · 팝';
  }
  const t = String(track.title || '').toLowerCase();
  const a = String(track.artist || '').toLowerCase();
  const al = String(track.album || '').toLowerCase();
  let best = '기본';
  let bestScore = 0;
  Object.keys(EQ_WORDS).forEach((genre) => {
    let score = 0;
    EQ_WORDS[genre].forEach((w) => {
      if (t.includes(w)) score += 3;
      if (a.includes(w)) score += 2;
      if (al.includes(w)) score += 1;
    });
    if (score > bestScore) { bestScore = score; best = genre; }
  });
  return best;
}

async function eqPrepare(previewUrl) {
  if (!eqState.on) return false;
  if (eqState.built) return eqState.corsOk;
  // A real cross-origin read is the only honest test of whether Web Audio can use this audio.
  try {
    // HEAD is a CORS-simple request: no preflight, and it still proves the CDN allows us.
    const res = await fetch(previewUrl, { method: 'HEAD' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    eqState.corsOk = true;
  } catch (e) {
    eqState.error = 'CORS ' + (e.message || e);
    eqState.corsOk = false;
    return false;
  }
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) { eqState.error = 'Web Audio 없음'; return false; }
  try {
    audio.crossOrigin = 'anonymous';
    // iOS only lets an AudioContext start from a gesture, so unlockAudio() has usually made
    // this one already; building the graph itself is allowed at any time.
    if (!eqState.ctx) eqState.ctx = new Ctx();
    eqState.node = eqState.ctx.createMediaElementSource(audio);
    let prev = eqState.node;
    EQ_HZ.forEach((hz) => {
      const band = eqState.ctx.createBiquadFilter();
      band.type = 'peaking';
      band.frequency.value = hz;
      band.Q.value = 1.0;
      band.gain.value = 0;
      prev.connect(band);
      prev = band;
      eqState.filters.push(band);
    });
    prev.connect(eqState.ctx.destination);
    eqState.built = true;
    eqState.active = true;
    return true;
  } catch (e) {
    eqState.error = 'Web Audio ' + (e.message || e);
    eqState.ctx = null;
    return false;
  }
}

function eqApply(genre) {
  eqState.genre = genre;
  if (!eqState.filters.length) return;
  const curve = EQ_CURVES[genre] || EQ_CURVES['기본'];
  eqState.filters.forEach((f, i) => {
    if (eqState.ctx) f.gain.setTargetAtTime(eqState.on ? curve[i] : 0, eqState.ctx.currentTime, 0.05);
  });
}

function eqLabel() {
  if (!eqState.on) return 'AI EQ · OFF';
  if (!eqState.active) return 'AI EQ · ' + (eqState.corsOk === false && eqState.error ? '제한' : '준비 중');
  return 'AI EQ · ' + eqState.genre;
}

function paintEq() {
  const chip = el('eqChip');
  if (!chip) return;
  chip.textContent = eqLabel();
  chip.classList.toggle('off', !eqState.on || !eqState.active);
}

// ---------- lyrics ----------
async function loadLyrics(track) {
  const key = keyOf(track);
  if (state.lyricKey === key) return;
  state.lyricKey = key;
  state.lyrics = null;
  state.lyricLines = [];
  state.lyricIndex = -1;
  renderLyrics('가사를 불러오는 중…');
  try {
    const url = ENDPOINTS.lrclib + '?track_name=' + encodeURIComponent(track.title)
      + '&artist_name=' + encodeURIComponent(track.artist || '');
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const rows = await res.json();
    if (state.lyricKey !== key) return;
    let best = null;
    let bestScore = -1;
    for (const r of rows) {
      if (r.instrumental) continue;
      const synced = r.syncedLyrics && /\[\d+:\d+/.test(r.syncedLyrics);
      const plain = r.plainLyrics || '';
      if (!synced && !plain) continue;
      let s = synced ? 100 : 40;
      if (track.duration && r.duration) {
        const d = Math.abs(r.duration - track.duration);
        if (d <= 2) s += 20; else if (d <= 5) s += 10; else if (d > 20) s -= 25;
      }
      if (s > bestScore) { bestScore = s; best = { synced: synced ? r.syncedLyrics : '', plain }; }
    }
    if (!best) { renderLyrics('가사를 찾지 못했어요'); return; }
    if (best.synced) {
      state.lyrics = parseLrc(best.synced);
      state.lyricLines = state.lyrics.map((l) => l.text);
      renderLyricLines();
    } else {
      state.lyrics = null;
      state.lyricLines = best.plain.split('\n').map((s) => s.trim());
      renderLyricLines();
    }
  } catch (e) {
    renderLyrics('가사를 불러오지 못했어요');
  }
}

function parseLrc(lrc) {
  const out = [];
  String(lrc || '').split('\n').forEach((row) => {
    const stamps = [...row.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    if (!stamps.length) return;
    let last = 0;
    const times = [];
    stamps.forEach((m) => {
      const frac = m[3] || '0';
      const ms = frac.length === 1 ? +frac * 100 : frac.length === 2 ? +frac * 10 : +frac;
      times.push((+m[1]) * 60000 + (+m[2]) * 1000 + ms);
      last = m.index + m[0].length;
    });
    const text = row.slice(last).trim();
    if (!text) return;
    times.forEach((t) => out.push({ t, text }));
  });
  return out.sort((a, b) => a.t - b.t);
}

function renderLyrics(msg) {
  el('lyrics').innerHTML = '<p>' + esc(msg) + '</p>';
}
function renderLyricLines() {
  el('lyrics').innerHTML = state.lyricLines.map((line) => '<p>' + esc(line) + '</p>').join('');
  state.lyricIndex = -1;
  highlight(state.lyrics, audio.currentTime * 1000);
}
function highlight(lines, ms) {
  if (!lines || !lines.length) return;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].t <= ms) idx = i; else break;
  }
  if (idx === state.lyricIndex) return;
  state.lyricIndex = idx;
  const nodes = el('lyrics').children;
  for (let i = 0; i < nodes.length; i++) {
    nodes[i].className = i === idx ? 'on' : (i < idx ? 'past' : '');
  }
  if (idx >= 0 && nodes[idx]) {
    const box = el('lyrics');
    const y = nodes[idx].offsetTop - box.clientHeight / 2;
    box.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
  }
}

// ---------- playback ----------
let audioUnlocked = false;
function unlockAudio() {
  if (audioUnlocked) return;
  audioUnlocked = true;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!eqState.ctx && Ctx) {
    try { eqState.ctx = new Ctx(); } catch (e) { /* no Web Audio */ }
  }
  // iOS: the first play() must come from a user gesture, so a silent tick is played once.
  try {
    audio.src = 'data:audio/mp4;base64,AAAAHGZ0eXBNNEEgAAAAAE00QSBtcDQyaXNvbQ==';
    audio.play().catch(() => {});
    audio.pause();
  } catch (e) { /* ignore */ }
  audio.removeAttribute('src');
}

async function playQueue(list, index) {
  state.queue = list || [];
  state.index = index >= 0 && index < state.queue.length ? index : 0;
  await playCurrent();
}

async function playCurrent() {
  const track = state.queue[state.index];
  if (!track) return;
  state.preparing = true;
  state.kind = '';
  state.source = '';
  paintMini();
  paintPlayer();
  try {
    const ready = await resolvePreview(track);
    if (!ready || !ready.preview) {
      toast('이 곡은 웹에서 재생할 수 없어요');
      state.preparing = false;
      paintMini();
      return;
    }
    state.preparing = false;
    state.kind = 'preview';
    state.source = 'iTunes 미리듣기';
    const genre = eqClassify(track, track.genre || ready.genre);
    await eqPrepare(ready.preview);
    if (eqState.ctx && eqState.ctx.state === 'suspended') eqState.ctx.resume().catch(() => {});
    eqApply(genre);
    paintEq();
    audio.src = ready.preview;
    await audio.play().catch(() => {
      toast('재생을 시작하려면 한 번 더 눌러 주세요');
    });
    state.playing = true;
    updateMediaSession(track);
    paintMini();
    paintPlayer();
    loadLyrics(track);
  } catch (e) {
    state.preparing = false;
    toast('재생 준비 실패 — ' + (e.message || e));
    paintMini();
  }
}

function togglePlay() {
  if (!state.queue.length) return;
  if (audio.paused) {
    if (!audio.src) { playCurrent(); return; }
    audio.play().catch(() => {});
  } else {
    audio.pause();
  }
}

function nextTrack() {
  if (!state.queue.length) return;
  state.index = (state.index + 1) % state.queue.length;
  playCurrent();
}
function prevTrack() {
  if (!state.queue.length) return;
  state.index = (state.index - 1 + state.queue.length) % state.queue.length;
  playCurrent();
}

function updateMediaSession(track) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist || 'Sol music',
      album: track.album || 'Sol music',
      artwork: track.art ? [{ src: track.art, sizes: '500x500', type: 'image/jpeg' }] : []
    });
    navigator.mediaSession.setActionHandler('play', () => audio.play());
    navigator.mediaSession.setActionHandler('pause', () => audio.pause());
    navigator.mediaSession.setActionHandler('previoustrack', prevTrack);
    navigator.mediaSession.setActionHandler('nexttrack', nextTrack);
  } catch (e) { /* ignore */ }
}

// ---------- library ----------
function loadLibrary() {
  const saved = readJson(LS_LIB);
  if (saved && Array.isArray(saved.playlists) && saved.playlists.length) {
    state.library = saved;
  } else {
    state.library = { playlists: [{ id: 'pl1', name: '내 목록', tracks: [] }] };
  }
  if (!state.library.playlists.some((p) => p.id === state.openPlaylist)) {
    state.openPlaylist = state.library.playlists[0].id;
  }
}
function saveLibrary() { writeJson(LS_LIB, state.library); }
function addToLibrary(track) {
  let list = state.library.playlists.find((p) => p.id === state.openPlaylist);
  if (!list) list = state.library.playlists[0];
  if (list.tracks.some((t) => keyOf(t) === keyOf(track))) {
    toast('이미 ‘' + list.name + '’에 있어요');
    return;
  }
  list.tracks.push({ title: track.title, artist: track.artist, album: track.album, art: track.art, preview: track.preview || '', duration: track.duration || 0 });
  saveLibrary();
  toast('‘' + list.name + '’에 담았어요');
  if (state.tab === 'mine') render();
}

// ---------- mixes ----------
function moodMix(mood, count) {
  const words = MOOD_WORDS[mood] || [];
  return state.chart
    .map((t) => {
      const hay = (t.title + ' ' + t.artist + ' ' + (t.album || '')).toLowerCase();
      let s = 0;
      words.forEach((w) => { if (hay.includes(w)) s += 12; });
      s += hash(mood + '|' + keyOf(t)) % 11;
      return { t, s };
    })
    .sort((x, y) => y.s - x.s)
    .slice(0, count)
    .map((x) => x.t);
}
function textMix(text, count) {
  const known = MOODS.find((m) => text.includes(m));
  if (known) return moodMix(known, count);
  const words = text.toLowerCase().split(/[^0-9a-z가-힣]+/).filter((w) => w.length > 1);
  return state.chart
    .map((t) => {
      const hay = (t.title + ' ' + t.artist + ' ' + (t.album || '')).toLowerCase();
      let s = 0;
      words.forEach((w) => { if (hay.includes(w)) s += 15; });
      s += hash('text|' + text + '|' + keyOf(t)) % 7;
      return { t, s };
    })
    .sort((x, y) => y.s - x.s)
    .slice(0, count)
    .map((x) => x.t);
}
function shuffleChart() {
  const copy = state.chart.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// ---------- views ----------
function trackRowHtml(t, index, withRank, queueId) {
  const rank = t.rank || index + 1;
  return '<div class="row" data-act="play" data-queue="' + queueId + '" data-index="' + index + '">'
    + (withRank ? '<div class="rank' + (rank <= 3 ? ' top' : '') + '">' + rank + '</div>' : '')
    + '<img loading="lazy" src="' + esc(t.art || '') + '" alt="" onerror="this.style.visibility=\'hidden\'" />'
    + '<div class="info"><div class="t">' + esc(t.title) + '</div><div class="a">' + esc(t.artist) + '</div></div>'
    + '<button class="play" data-act="play" data-queue="' + queueId + '" data-index="' + index + '" aria-label="재생">▶</button>'
    + '</div>';
}

function viewHome() {
  const top = state.chart[0];
  const rows = state.chart.slice(0, 5);
  let html = ''
    + '<div class="searchbar"><input id="homeSearch" placeholder="노래 · 가수 · 분위기 검색" value="' + esc(state.search.q) + '" />'
    + '<button data-act="search" type="button">검색</button></div>'
    + '<div class="hero">'
    + '<img src="' + esc(top ? top.art : '') + '" alt="" />'
    + '<div class="hero-body"><div class="hero-kicker">오늘 1위 · 실시간 차트</div>'
    + '<div class="hero-title">' + esc(top ? top.title : '차트를 불러오는 중') + '</div>'
    + '<div class="hero-artist">' + esc(top ? top.artist : '') + '</div>'
    + '<div class="hero-actions"><button class="pill solid" data-act="playAll" type="button">▶ 지금 듣기</button>'
    + '<button class="pill" data-act="shuffle" type="button">차트 셔플</button></div></div></div>'
    + '<div class="section-head"><h2>실시간 차트</h2><button data-act="tab" data-tab="chart" type="button">전체 보기 ›</button></div>';
  html += rows.map((t, i) => trackRowHtml(t, i, true, 'chart')).join('');
  if (!rows.length) html += '<div class="empty">차트를 불러오지 못했어요. 아래 새로고침을 눌러 보세요.</div>';

  html += '<div class="section-head"><h2>상황별 믹스 · AI DJ</h2></div><div class="chips">'
    + MOODS.map((m) => '<button class="chip' + (m === state.mood ? ' on' : '') + '" data-act="mood" data-mood="' + m + '" type="button">' + m + '</button>').join('')
    + '</div>'
    + '<div class="moodbar"><input id="moodInput" placeholder="분위기 입력 (예: 비 오는 밤, 출근길)" />'
    + '<button data-act="mixText" type="button">믹스</button></div>';

  if (state.moodNote) html += '<div class="note">지금 재생: ' + esc(state.moodNote) + '</div>';
  html += '<div class="note" style="margin-top:16px">Sol music 1.0.0 · 광고 없음<br />웹 버전은 공식 30초 미리듣기로 재생하고, 곡에 맞춰 AI EQ가 자동으로 붙습니다. 전체 재생은 Android 앱에서.</div>';
  return html;
}

function viewChart() {
  const stamp = state.chartAt
    ? (state.chartSource || '차트') + ' · ' + new Date(state.chartAt).toLocaleString('ko-KR', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' 기준'
    : (state.chartSource || '저장된 차트');
  let html = '<div class="section-head"><h2>실시간 차트</h2>'
    + '<button data-act="refresh" type="button">새로고침</button></div>'
    + '<div class="stamp">' + esc(stamp) + (state.chartError ? ' · ' + esc(state.chartError) : '') + '</div>';
  html += state.chart.map((t, i) => trackRowHtml(t, i, true, 'chart')).join('');
  if (!state.chart.length) html += '<div class="empty">차트를 불러오지 못했어요.</div>';
  return html;
}

function viewSearch() {
  let html = '<div class="searchbar"><input id="searchInput" placeholder="노래 · 가수 · 분위기 검색" value="' + esc(state.search.q) + '" />'
    + '<button data-act="search" type="button">검색</button></div>';
  const s = state.search;
  if (s.busy) html += '<div class="stamp">"' + esc(s.q) + '" 검색 중…</div>';
  else if (!s.ran) html += '<div class="empty">노래 제목이나 가수를 검색해 보세요.<br />검색 결과는 iTunes 카탈로그에서 가져옵니다.</div>';
  else if (!s.items.length) html += '<div class="stamp">"' + esc(s.q) + '" 결과가 없어요' + (s.error ? ' (' + esc(s.error) + ')' : '') + '</div>';
  else html += '<div class="stamp">"' + esc(s.q) + '" ' + s.items.length + '곡' + (s.error ? ' · ' + esc(s.error) : '') + '</div>'
    + s.items.map((t, i) => trackRowHtml(t, i, false, 'search')).join('');
  return html;
}

function viewMine() {
  const lists = state.library.playlists;
  let html = '<div class="section-head"><h2>내 음악</h2><button data-act="newList" type="button">+ 새 목록</button></div>'
    + '<div class="stamp">' + lists.length + '개 목록 · '
    + lists.reduce((n, p) => n + p.tracks.length, 0) + '곡</div>';
  if (!lists.length) return html + '<div class="empty">아직 담은 곡이 없어요.</div>';
  lists.forEach((p) => {
    const open = p.id === state.openPlaylist;
    html += '<div class="card"><div class="card-row">'
      + '<span class="name">' + esc(p.name) + '</span><span class="size">' + p.tracks.length + '곡</span>'
      + '<span class="spacer"></span>'
      + (p.tracks.length ? '<button class="act" data-act="playList" data-list="' + p.id + '" type="button">▶ 전체</button>' : '')
      + (p.name !== '내 목록' ? '<button class="act muted" data-act="delList" data-list="' + p.id + '" type="button">삭제</button>' : '')
      + '</div>';
    if (open) {
      html += '<div class="card-body">';
      if (!p.tracks.length) html += '<div class="empty" style="padding:0 14px 10px">곡을 담아 보세요</div>';
      p.tracks.forEach((t, i) => {
        html += '<div class="mrow" data-act="playInList" data-list="' + p.id + '" data-index="' + i + '">'
          + '<img src="' + esc(t.art || '') + '" alt="" onerror="this.style.visibility=\'hidden\'" />'
          + '<div class="info"><div class="t">' + esc(t.title) + '</div><div class="a">' + esc(t.artist) + '</div></div>'
          + '<button class="x" data-act="rmTrack" data-list="' + p.id + '" data-index="' + i + '" type="button" aria-label="빼기">✕</button>'
          + '</div>';
      });
      html += '</div>';
    }
    html += '</div>';
  });
  return html;
}

function render() {
  const screen = el('screen');
  if (state.tab === 'home') screen.innerHTML = viewHome();
  else if (state.tab === 'chart') screen.innerHTML = viewChart();
  else if (state.tab === 'search') screen.innerHTML = viewSearch();
  else screen.innerHTML = viewMine();

  document.querySelectorAll('.tab').forEach((b) => {
    b.classList.toggle('on', b.dataset.tab === state.tab);
  });
  paintMini();
  paintPlayer();
}

function paintMini() {
  const t = state.queue[state.index];
  const mini = el('mini');
  if (!t) { mini.hidden = true; return; }
  mini.hidden = false;
  el('miniArt').src = t.art || '';
  el('miniTitle').textContent = t.title;
  el('miniSub').textContent = state.preparing ? '준비 중…' : (state.playing ? (t.artist || '') : '일시정지 · ' + (t.artist || ''));
  el('miniPlay').textContent = state.playing ? '⏸' : '▶';
}

function paintPlayer() {
  const t = state.queue[state.index];
  if (!t) return;
  el('playerArt').src = t.art || '';
  el('playerTitle').textContent = t.title;
  el('playerArtist').textContent = t.artist || '';
  el('playerBadge').textContent = state.preparing ? '준비 중…'
    : state.kind === 'preview' ? '30초 공식 미리듣기 · ' + state.source : '';
  el('pPlay').textContent = state.playing ? '⏸' : '▶';
  paintEq();
  const link = el('playerLink');
  link.href = ENDPOINTS.youtubeSearch + encodeURIComponent((t.artist || '') + ' ' + t.title);
  link.hidden = !(state.kind === 'preview');
}

// ---------- storage ----------
function readJson(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}
function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (e) {
    return false;
  }
}

// ---------- events ----------
document.addEventListener('pointerdown', unlockAudio, { once: true });

document.addEventListener('click', async (ev) => {
  const target = ev.target.closest('[data-act]');
  if (target) {
    const act = target.dataset.act;
    if (act === 'play' || act === 'playAll') {
      const q = target.dataset.queue;
      const list = q === 'chart' ? state.chart : q === 'search' ? state.search.items : state.queue;
      const index = target.dataset.index ? +target.dataset.index : 0;
      await playQueue(list, index);
      return;
    }
    if (act === 'shuffle') { await playQueue(shuffleChart(), 0); toast('차트를 섞어서 재생해요'); return; }
    if (act === 'mood') {
      state.mood = target.dataset.mood;
      const mix = moodMix(state.mood, 15);
      state.moodNote = state.mood + ' 믹스 ' + mix.length + '곡';
      await playQueue(mix, 0);
      render();
      return;
    }
    if (act === 'mixText') {
      const input = el('moodInput');
      const text = (input ? input.value : '').trim();
      if (!text) { toast('분위기를 적어 주세요'); return; }
      const mix = textMix(text, 15);
      state.moodNote = '"' + text + '" 믹스';
      await playQueue(mix, 0);
      render();
      return;
    }
    if (act === 'tab') { state.tab = target.dataset.tab; writeJson(LS_TAB, state.tab); render(); return; }
    if (act === 'refresh') { toast('차트를 새로 받는 중…'); await refreshChart(true); return; }
    if (act === 'search') {
      const input = el('homeSearch') || el('searchInput');
      const q = (input ? input.value : '').trim();
      if (!q) { state.tab = 'search'; render(); return; }
      await runSearch(q);
      return;
    }
    if (act === 'playList') {
      const p = state.library.playlists.find((x) => x.id === target.dataset.list);
      if (p && p.tracks.length) await playQueue(p.tracks, 0);
      return;
    }
    if (act === 'playInList') {
      const p = state.library.playlists.find((x) => x.id === target.dataset.list);
      if (p) await playQueue(p.tracks, +target.dataset.index);
      return;
    }
    if (act === 'delList') {
      state.library.playlists = state.library.playlists.filter((x) => x.id !== target.dataset.list);
      state.openPlaylist = state.library.playlists[0] ? state.library.playlists[0].id : 'pl1';
      saveLibrary();
      render();
      return;
    }
    if (act === 'rmTrack') {
      const p = state.library.playlists.find((x) => x.id === target.dataset.list);
      if (p) {
        p.tracks.splice(+target.dataset.index, 1);
        saveLibrary();
        render();
      }
      return;
    }
    if (act === 'newList') {
      const name = prompt('새 목록 이름', '새 목록');
      if (!name) return;
      const id = 'pl' + Date.now().toString(36);
      state.library.playlists.push({ id, name: name.trim() || '새 목록', tracks: [] });
      state.openPlaylist = id;
      saveLibrary();
      render();
      return;
    }
  }

  const cardRow = ev.target.closest('.card-row');
  if (cardRow && !ev.target.closest('[data-act]')) {
    const card = cardRow.parentElement;
    const list = state.library.playlists.find((p) => p.name === cardRow.querySelector('.name').textContent);
    if (list) {
      state.openPlaylist = state.openPlaylist === list.id ? '' : list.id;
      render();
    }
    return;
  }

  if (ev.target.closest('.row') && !ev.target.closest('[data-act]')) {
    const row = ev.target.closest('.row');
    const q = row.dataset.queue;
    const list = q === 'chart' ? state.chart : q === 'search' ? state.search.items : state.queue;
    await playQueue(list, +row.dataset.index);
  }
});

el('tabs').addEventListener('click', (ev) => {
  const b = ev.target.closest('.tab');
  if (!b) return;
  state.tab = b.dataset.tab;
  writeJson(LS_TAB, state.tab);
  render();
});

el('miniPlay').addEventListener('click', (ev) => { ev.stopPropagation(); togglePlay(); });
el('miniNext').addEventListener('click', (ev) => { ev.stopPropagation(); nextTrack(); });
el('miniPrev').addEventListener('click', (ev) => { ev.stopPropagation(); prevTrack(); });
el('mini').addEventListener('click', () => { el('player').hidden = false; paintPlayer(); });
el('closePlayer').addEventListener('click', () => { el('player').hidden = true; });
el('addBtn').addEventListener('click', () => {
  const t = state.queue[state.index];
  if (t) addToLibrary(t);
});
el('pPlay').addEventListener('click', togglePlay);
el('pNext').addEventListener('click', nextTrack);
el('pPrev').addEventListener('click', prevTrack);
el('eqChip').addEventListener('click', () => {
  eqState.on = !eqState.on;
  eqApply(eqState.genre);
  paintEq();
  toast(eqState.on ? 'AI EQ 켜짐 · ' + eqState.genre
    : 'AI EQ 꺼짐');
});

el('lyricsToggle').addEventListener('click', () => {
  state.lyricsOpen = !state.lyricsOpen;
  el('lyrics').style.display = state.lyricsOpen ? '' : 'none';
  el('lyricsToggle').textContent = state.lyricsOpen ? '접기' : '펼치기';
});

const seek = el('seek');
seek.addEventListener('input', () => {
  state.dragging = true;
  const dur = (audio.duration || 0) * 1000;
  el('posText').textContent = fmt((seek.value / 1000) * dur);
});
seek.addEventListener('change', () => {
  const dur = audio.duration || 0;
  if (dur) audio.currentTime = (seek.value / 1000) * dur;
  state.dragging = false;
});

audio.addEventListener('timeupdate', () => {
  const pos = audio.currentTime * 1000;
  const dur = (audio.duration || 0) * 1000;
  el('posText').textContent = fmt(pos);
  el('durText').textContent = fmt(dur);
  if (!state.dragging && dur) seek.value = String(Math.round((pos / dur) * 1000));
  highlight(state.lyrics, pos);
});
audio.addEventListener('play', () => { state.playing = true; paintMini(); paintPlayer(); });
audio.addEventListener('pause', () => { state.playing = false; paintMini(); paintPlayer(); });
audio.addEventListener('ended', () => { nextTrack(); });
audio.addEventListener('error', () => {
  if (audio.src && state.kind === 'preview' && state.queue.length > 1) {
    toast('재생이 끊겨 다음 곡으로 넘어갑니다');
    nextTrack();
  }
});

el('settingsBtn').addEventListener('click', () => {
  alert('Sol music 1.0.0 (웹)\n\n'
    + '· 차트: 벅스 실시간 차트\n'
    + '· 검색: iTunes 카탈로그\n'
    + '· 가사: LRCLIB\n'
    + '· 재생: 공식 30초 미리듣기\n'
    + '· AI EQ: 브라우저 Web Audio 10밴드 (' + (eqState.active ? '작동 중' : '대기') + ')\n\n'
    + '전체 곡 재생은 Android 앱에서 지원합니다.\n'
    + '광고는 없습니다.');
});

async function runSearch(q) {
  state.tab = 'search';
  state.search = { q, items: [], busy: true, error: '', ran: true };
  render();
  try {
    const items = await itunesSearch(q, 20);
    state.search.items = items;
    state.search.busy = false;
    state.search.error = '';
  } catch (e) {
    // Offline or blocked: answer from the chart we already hold.
    const k = fold(q);
    state.search.items = state.chart.filter((t) => fold(t.title).includes(k) || fold(t.artist).includes(k));
    state.search.busy = false;
    state.search.error = state.search.items.length ? '차트에서 찾은 결과' : '검색 실패';
  }
  render();
}

// ---------- boot ----------
(async function boot() {
  loadLibrary();
  const tab = readJson(LS_TAB);
  if (tab === 'chart' || tab === 'search' || tab === 'mine' || tab === 'home') state.tab = tab;
  const saved = readJson(LS_CHART);
  if (saved && saved.tracks && saved.tracks.length) {
    state.chart = saved.tracks;
    state.chartAt = saved.at || 0;
    state.chartSource = saved.source || '';
  } else {
    state.chart = await loadSeedChart();
    state.chartSource = '저장된 차트';
  }
  render();
  refreshChart(false);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();

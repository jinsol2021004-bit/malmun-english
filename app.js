/*! 말문 영어 웹 버전 v1.0.0 · 2026-11-30 · 오프라인 학습 · 개인정보 수집 없음 */
/*!
 * 말문 영어 — 웹 브리지 v1.0.0
 *
 * APK에서 Java가 맡던 세 가지 일을 브라우저 표준 API로 대신한다.
 *   TTS   window.speechSynthesis   (en-US / en-GB / en-AU, 0.8x / 1.0x / 1.2x)
 *   STT   SpeechRecognition | webkitSpeechRecognition (실시간 자막 + 후보 5개)
 *   저장   localStorage            (차단·사생활 모드에서는 메모리 폴백)
 *
 * 앱 코드(app.js)는 네이티브와 같은 계약(window.AndroidTTS / AndroidSpeech /
 * AndroidStore)으로 이 브리지를 호출한다. 같은 계약을 window.MalmunNative로도
 * 노출해, 브라우저 환경 여부를 앱이 확인할 수 있게 한다.
 */
(function (w, d) {
  'use strict';
  if (w.MalmunNative && w.MalmunNative.__ready) return;

  var KEY = 'malmun.v1';
  var VERSION = '1.0.0';

  /* ------------------------------------------------------------- notices */
  /* 앱의 토스트로 이어지는 안내 채널. 브리지는 화면을 직접 그리지 않는다. */
  function notice(text, kind) {
    if (!text) return;
    try {
      var ev;
      if (typeof w.CustomEvent === 'function') {
        ev = new w.CustomEvent('malmun:notice', { detail: { text: text, kind: kind || 'info' } });
      } else {
        ev = d.createEvent('CustomEvent');
        ev.initCustomEvent('malmun:notice', false, false, { text: text, kind: kind || 'info' });
      }
      w.dispatchEvent(ev);
    } catch (e) { /* 안내를 못 띄워도 학습은 계속된다 */ }
  }

  function clampRate(r) {
    r = parseFloat(r);
    if (!isFinite(r) || r <= 0) return 1;
    return Math.max(0.5, Math.min(2, Math.round(r * 100) / 100));
  }

  /* ----------------------------------------------------------------- tts */
  var synth = ('speechSynthesis' in w) ? w.speechSynthesis : null;
  var Utter = w.SpeechSynthesisUtterance || null;
  var ACCENTS = { 'en-US': 1, 'en-GB': 1, 'en-AU': 1 };

  var ttsState = {
    ready: !!(synth && Utter),
    accent: 'en-US',
    rate: 1,
    error: '',
    unlocked: false,
    voices: [],
    lastVoice: '',
    engine: 'web-speech-synthesis'
  };

  var speakBusy = false;
  var speakTimer = null;
  var lastUtter = null;
  var voiceNoticeShown = false;
  var voiceWaitTimer = null;
  var accentNotice = {};

  function normLang(lang) {
    return String(lang || '').replace('_', '-').toLowerCase();
  }

  function refreshVoices() {
    if (!synth || typeof synth.getVoices !== 'function') { ttsState.voices = []; return ttsState.voices; }
    try {
      var list = synth.getVoices() || [];
      // 일부 브라우저는 voices를 배열이 아닌 유사 배열로 준다.
      ttsState.voices = Array.prototype.slice.call(list);
      if (ttsState.voices.length && ttsState.error === 'no-voices') ttsState.error = '';
    } catch (e) {
      ttsState.voices = [];
    }
    return ttsState.voices;
  }

  /**
   * 현재 억양에 가장 맞는 음성을 고른다.
   * 1) 언어 코드가 정확히 같은 음성  2) 같은 영어권(예: en-US → en-GB)
   * 3) 아무 영어 음성. 없으면 null(브라우저 기본 음성 + lang 지정으로 재생).
   */
  function pickVoice(accent) {
    accent = ACCENTS[accent] ? accent : 'en-US';
    var all = ttsState.voices.length ? ttsState.voices : refreshVoices();
    if (!all.length) return null;
    var want = normLang(accent);
    var exact = [], sameBase = [], anyEn = [];
    for (var i = 0; i < all.length; i++) {
      var v = all[i];
      if (!v) continue;
      var lang = normLang(v.lang);
      var base = lang.split('-')[0];
      if (lang === want) exact.push(v);
      else if (base === want.split('-')[0]) sameBase.push(v);
      else if (base === 'en' || base === '') anyEn.push(v);
    }
    function prefer(list) {
      for (var k = 0; k < list.length; k++) if (list[k].localService) return list[k];
      return list[0];
    }
    if (exact.length) return prefer(exact);
    if (sameBase.length) {
      if (!accentNotice[accent]) {
        accentNotice[accent] = true;
        var fallback = prefer(sameBase);
        notice(accentLabel(accent) + ' 음성이 이 브라우저에 없어 ' + accentLabel(fallback.lang) + ' 음성으로 재생해요.');
      }
      return prefer(sameBase);
    }
    return null;
  }

  function accentLabel(lang) {
    var l = normLang(lang);
    if (l.indexOf('en-gb') === 0) return '영국식';
    if (l.indexOf('en-au') === 0) return '호주식';
    if (l.indexOf('en-us') === 0) return '미국식';
    return '영어';
  }

  function englishVoiceCount() {
    var all = ttsState.voices.length ? ttsState.voices : refreshVoices(), n = 0;
    for (var i = 0; i < all.length; i++) {
      if (all[i] && normLang(all[i].lang).indexOf('en') === 0) n++;
    }
    return n;
  }

  /* iOS 사파리는 음성 목록이 늦게 채워진다. 잠시 기다렸다가 한 번만 안내한다. */
  function scheduleVoiceNotice() {
    if (voiceNoticeShown || voiceWaitTimer) return;
    voiceWaitTimer = setTimeout(function () {
      voiceWaitTimer = null;
      refreshVoices();
      if (voiceNoticeShown) return;
      if (englishVoiceCount() === 0) {
        voiceNoticeShown = true;
        ttsState.error = 'no-voices';
        notice('이 브라우저에서 영어 음성을 찾지 못했어요. 기기 설정에서 영어 음성을 추가하면 발음이 더 정확해져요. 문장은 기본 음성으로 재생돼요.');
      }
    }, 1500);
  }

  function stopSpeaking() {
    if (speakTimer) { clearTimeout(speakTimer); speakTimer = null; }
    speakBusy = false;
    lastUtter = null;
    if (!synth) return;
    try { synth.cancel(); } catch (e) { }
  }

  function utter(text, rate) {
    var u = new Utter(text);
    u.lang = ttsState.accent;
    var v = pickVoice(ttsState.accent);
    if (v) { u.voice = v; ttsState.lastVoice = v.name || v.lang || ''; }
    else { ttsState.lastVoice = ''; }
    u.rate = clampRate(rate);
    u.pitch = 1;
    u.volume = 1;
    u.onstart = function () { speakBusy = true; };
    u.onend = function () { if (lastUtter === u) speechDone(); };
    u.onerror = function (ev) {
      var code = ev && ev.error;
      if (lastUtter === u) speechDone();
      if (code === 'not-allowed' || code === 'NotAllowedError') {
        ttsState.error = 'blocked';
        notice('브라우저가 소리 재생을 막았어요. 화면을 한 번 누른 뒤 다시 [듣기]를 눌러 주세요.');
      }
    };
    lastUtter = u;
    try {
      synth.speak(u);
    } catch (e) {
      ttsState.error = 'speak-failed';
      speechDone();
      return false;
    }
    return true;
  }

  function speechDone() {
    speakBusy = false;
    lastUtter = null;
  }

  /**
   * 발음 재생. iOS 사파리는 첫 사용자 탭 안에서 호출된 재생만 허용하므로
   * 버튼 탭 핸들러에서 곧바로 불리면 지연 없이 재생한다.
   */
  function speak(text, rate) {
    text = String(text == null ? '' : text).trim();
    if (!text) return false;
    if (!synth || !Utter) {
      ttsState.error = 'unsupported';
      notice('이 브라우저는 발음 재생을 지원하지 않아요. 최신 크롬·사파리에서 열어 주세요.');
      return false;
    }
    var r = clampRate(rate || ttsState.rate);
    refreshVoices();
    if (englishVoiceCount() === 0) scheduleVoiceNotice();

    var wasBusy = speakBusy || !!(synth && synth.speaking);
    try { synth.cancel(); } catch (e) { }
    speakBusy = false;
    lastUtter = null;

    if (wasBusy) {
      // 재생 중이던 문장을 끊고 새 문장을 이어서 말한다. (크롬 cancel 직후 speak 유실 방지)
      if (speakTimer) clearTimeout(speakTimer);
      speakTimer = setTimeout(function () {
        speakTimer = null;
        utter(text, r);
      }, 70);
      return true;
    }
    return utter(text, r);
  }

  /* 첫 사용자 터치에서 무음 발화로 오디오 잠금을 푼다(아이폰). */
  function unlock() {
    if (ttsState.unlocked) return true;
    if (!synth || !Utter) return false;
    try {
      var u = new Utter(' ');
      u.lang = ttsState.accent;
      u.volume = 0;
      u.rate = 1;
      u.onstart = function () { };
      u.onend = function () { };
      synth.speak(u);
      ttsState.unlocked = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  function bindUnlock() {
    if (!synth || !d || typeof d.addEventListener !== 'function') return;
    var events = ['pointerdown', 'touchstart', 'mousedown', 'keydown'];
    function once() {
      unlock();
      for (var i = 0; i < events.length; i++) {
        try { d.removeEventListener(events[i], once, true); } catch (e) { }
      }
    }
    for (var i = 0; i < events.length; i++) {
      try { d.addEventListener(events[i], once, { capture: true, passive: true }); } catch (e) {
        try { d.addEventListener(events[i], once, true); } catch (e2) { }
      }
    }
  }

  if (synth) {
    try {
      if (typeof synth.addEventListener === 'function') {
        synth.addEventListener('voiceschanged', function () { refreshVoices(); });
      } else {
        synth.onvoiceschanged = function () { refreshVoices(); };
      }
    } catch (e) { }
    refreshVoices();
    bindUnlock();
  }

  /* ----------------------------------------------------------------- stt */
  var Rec = w.SpeechRecognition || w.webkitSpeechRecognition || null;
  var asrState = {
    available: !!Rec,
    permission: 'unknown',   // granted | prompt | denied | unknown
    listening: false,
    lang: 'en-US',
    interim: '',
    lastError: '',
    engine: Rec ? (w.SpeechRecognition ? 'speech-recognition' : 'webkit-speech-recognition') : 'none'
  };
  var rec = null;
  var recDone = false;

  function emit(ev) {
    try {
      if (typeof w.__srEvent === 'function') w.__srEvent(ev);
    } catch (e) { }
  }

  function emitLater(ev, ms) {
    setTimeout(function () { emit(ev); }, typeof ms === 'number' ? ms : 0);
  }

  function stopRec() {
    var r = rec;
    rec = null;
    if (!r) return;
    try { r.abort(); } catch (e) { }
  }

  function refreshPermission() {
    try {
      if (w.navigator && w.navigator.permissions && typeof w.navigator.permissions.query === 'function') {
        w.navigator.permissions.query({ name: 'microphone' }).then(function (p) {
          asrState.permission = p.state || 'unknown';
          try {
            p.onchange = function () { asrState.permission = p.state || 'unknown'; };
          } catch (e) { }
        }).catch(function () { });
      }
    } catch (e) { }
  }
  refreshPermission();

  function insecure() {
    // https가 아닌 주소(http://)에서는 브라우저가 마이크를 막는다. file://은 예외.
    try {
      if (w.isSecureContext === false) return true;
      var p = w.location && w.location.protocol;
      if (p === 'http:' && w.location.hostname !== 'localhost' && w.location.hostname !== '127.0.0.1') return true;
    } catch (e) { }
    return false;
  }

  function mapError(code) {
    switch (code) {
      case 'no-speech': return { type: 'error', code: 'no-match' };
      case 'aborted': return { type: 'error', code: 'cancelled' };
      case 'audio-capture': return { type: 'error', code: 'audio' };
      case 'network': return { type: 'error', code: 'network' };
      case 'language-not-supported': return { type: 'error', code: 'language' };
      case 'not-allowed':
      case 'service-not-allowed':
        asrState.permission = 'denied';
        return { type: 'permission', granted: false, canAsk: false, reason: code };
      default: return { type: 'error', code: code || 'error' };
    }
  }

  function start(lang) {
    asrState.lang = ACCENTS[lang] ? lang : (lang || ttsState.accent || 'en-US');
    asrState.interim = '';
    asrState.lastError = '';
    if (rec) { stopRec(); }
    recDone = true;

    if (!Rec) {
      emitLater({ type: 'error', code: 'unavailable' });
      return false;
    }
    if (insecure()) {
      asrState.lastError = 'insecure';
      emitLater({ type: 'error', code: 'insecure' });
      return false;
    }
    if (asrState.permission === 'denied') {
      emitLater({ type: 'permission', granted: false, canAsk: false, reason: 'denied' });
      return false;
    }

    var r;
    try {
      r = new Rec();
      r.lang = asrState.lang;
      r.interimResults = true;
      r.maxAlternatives = 5;
      r.continuous = false;
    } catch (e) {
      emitLater({ type: 'error', code: 'unavailable' });
      return false;
    }

    rec = r;
    recDone = false;
    asrState.listening = true;

    r.onstart = function () {
      asrState.listening = true;
      emit({ type: 'begin' });
    };
    r.onaudiostart = function () { emit({ type: 'speech' }); };
    r.onspeechstart = function () { emit({ type: 'speech' }); };
    r.onspeechend = function () { };
    r.onresult = function (ev) {
      if (recDone) return;
      var alts = [], interim = '';
      var results = (ev && ev.results) || [];
      for (var i = 0; i < results.length; i++) {
        var res = results[i];
        if (res && res.isFinal) {
          for (var k = 0; k < res.length; k++) {
            var t = res[k] && res[k].transcript;
            if (t && String(t).trim()) alts.push(String(t).trim());
          }
        } else if (!interim && res && res[0] && res[0].transcript) {
          interim = String(res[0].transcript);
        }
      }
      if (interim) {
        asrState.interim = interim;
        emit({ type: 'partial', text: interim });
      }
      if (alts.length) {
        recDone = true;
        asrState.listening = false;
        asrState.permission = 'granted';
        var uniq = [];
        for (var j = 0; j < alts.length && uniq.length < 5; j++) {
          if (uniq.indexOf(alts[j]) < 0) uniq.push(alts[j]);
        }
        emit({ type: 'result', matches: uniq });
      }
    };
    r.onnomatch = function () {
      if (recDone) return;
      recDone = true;
      asrState.listening = false;
      emit({ type: 'error', code: 'no-match' });
    };
    r.onerror = function (ev) {
      if (recDone) return;
      recDone = true;
      asrState.listening = false;
      asrState.lastError = (ev && ev.error) || 'error';
      emit(mapError(asrState.lastError));
    };
    r.onend = function () {
      asrState.listening = false;
      if (!recDone) {
        recDone = true;
        emit({ type: 'end' });
      }
      if (rec === r) rec = null;
    };

    try {
      r.start();
    } catch (e2) {
      recDone = true;
      asrState.listening = false;
      asrState.lastError = 'start-failed';
      emitLater({ type: 'error', code: 'start-failed' });
      return false;
    }
    return true;
  }

  function cancel() {
    recDone = true;
    asrState.listening = false;
    asrState.interim = '';
    stopRec();
  }

  function stop() {
    var r = rec;
    if (!r) return;
    try { r.stop(); } catch (e) { }
  }

  function openSettings() {
    var ua = '';
    try { ua = String(w.navigator.userAgent || ''); } catch (e) { }
    var iOS = /iP(hone|ad|od)/.test(ua) || (/Macintosh/.test(ua) && 'ontouchend' in d);
    var msg;
    if (asrState.permission === 'denied') {
      if (iOS) msg = '아이폰은 설정 앱 → Safari → 마이크에서 허용한 뒤, 이 페이지를 새로고침해 주세요.';
      else if (/Android/.test(ua)) msg = '주소창 왼쪽 자물쇠(사이트 정보) → 권한 → 마이크를 허용한 뒤 새로고침해 주세요.';
      else msg = '주소창 왼쪽 자물쇠 아이콘 → 마이크 → 허용으로 바꾼 뒤 새로고침해 주세요.';
    } else if (insecure()) {
      msg = '음성 인식은 https:// 주소에서만 열려요. 주소가 https로 시작하는지 확인해 주세요.';
    } else if (!Rec) {
      msg = '이 브라우저는 음성 인식을 지원하지 않아요. 크롬·사파리 최신 버전을 쓰시거나 키보드로 입력해 주세요.';
    } else {
      msg = '마이크를 켜려면 화면의 [허용]을 눌러 주세요. 창이 안 뜨면 주소창의 자물쇠에서 마이크를 허용해 주세요.';
    }
    notice(msg);
    refreshPermission();
  }

  /* --------------------------------------------------------------- store */
  var mem = {};
  var storeState = { mode: 'unknown', error: '' };

  function probeStorage() {
    try {
      var s = w.localStorage;
      if (!s) throw new Error('localStorage 없음');
      var probe = '__malmun_probe__';
      s.setItem(probe, '1');
      s.removeItem(probe);
      storeState.mode = 'local';
      storeState.error = '';
      return s;
    } catch (e) {
      storeState.mode = 'memory';
      storeState.error = String((e && e.name) || (e && e.message) || e);
      return null;
    }
  }

  function storeGet() {
    var s = storeState.mode === 'local' ? probeStorage() : null;
    if (s) {
      try {
        var v = s.getItem(KEY);
        if (v != null) return v;
      } catch (e) { storeState.mode = 'memory'; }
    }
    return mem[KEY] == null ? '' : mem[KEY];
  }

  function storePut(json) {
    json = String(json == null ? '' : json);
    mem[KEY] = json;                       // 메모리 미러는 항상 최신으로 둔다
    var s = storeState.mode === 'local' ? probeStorage() : null;
    if (!s) { if (storeState.mode === 'unknown' || storeState.mode === 'local') probeStorage(); return false; }
    try {
      s.setItem(KEY, json);
      return true;
    } catch (e) {
      storeState.error = String((e && e.name) || e);
      return false;
    }
  }

  function storeClear() {
    delete mem[KEY];
    var s = storeState.mode === 'local' ? probeStorage() : null;
    if (!s) return false;
    try { s.removeItem(KEY); return true; } catch (e) { return false; }
  }

  probeStorage();

  /* ------------------------------------------------------------- adapters */
  function ttsStatus() {
    return JSON.stringify({
      ready: ttsState.ready,
      engine: ttsState.engine,
      accent: ttsState.accent,
      rate: ttsState.rate,
      error: ttsState.error,
      unlocked: ttsState.unlocked,
      voice: ttsState.lastVoice,
      voices: ttsState.voices.map(function (v) { return v && v.lang; }).filter(Boolean)
    });
  }

  function asrStatus() {
    return JSON.stringify({
      available: asrState.available,
      permission: asrState.permission !== 'denied',
      permissionState: asrState.permission,
      listening: asrState.listening,
      lang: asrState.lang,
      engine: asrState.engine
    });
  }

  w.AndroidTTS = {
    status: ttsStatus,
    speak: function (t) { return speak(t, ttsState.rate); },
    speakAt: function (t, r) { return speak(t, r); },
    queue: function (t, r) { return speak(t, r); },
    stop: stopSpeaking,
    setAccent: function (a) { ttsState.accent = ACCENTS[a] ? a : 'en-US'; return ttsState.accent; },
    setRate: function (r) { ttsState.rate = clampRate(r); return ttsState.rate; },
    unlock: unlock,
    getVoices: function () {
      return ttsState.voices.map(function (v) { return { name: v.name || '', lang: v.lang || '' }; });
    }
  };

  w.AndroidSpeech = {
    status: asrStatus,
    start: start,
    stop: stop,
    cancel: cancel,
    openSettings: openSettings
  };

  w.AndroidStore = {
    get: storeGet,
    put: storePut,
    clear: storeClear,
    status: function () {
      return JSON.stringify({ mode: storeState.mode, key: KEY, error: storeState.error });
    }
  };

  w.MalmunNative = {
    __ready: true,
    platform: 'web',
    version: VERSION,
    cap: {
      tts: ttsState.ready,
      asr: asrState.available,
      storage: storeState.mode === 'local',
      speechRecognition: !!w.SpeechRecognition,
      webkitSpeechRecognition: !!w.webkitSpeechRecognition
    },
    tts: {
      speak: speak,
      stop: stopSpeaking,
      unlock: unlock,
      setAccent: function (a) { ttsState.accent = ACCENTS[a] ? a : 'en-US'; return ttsState.accent; },
      setRate: function (r) { ttsState.rate = clampRate(r); return ttsState.rate; },
      getVoices: w.AndroidTTS.getVoices,
      status: function () { return JSON.parse(ttsStatus()); }
    },
    asr: {
      start: start,
      stop: stop,
      cancel: cancel,
      openSettings: openSettings,
      isSecure: function () { return !insecure(); },
      status: function () { return JSON.parse(asrStatus()); }
    },
    store: {
      get: storeGet,
      put: storePut,
      clear: storeClear,
      status: function () { return JSON.parse(w.AndroidStore.status()); }
    },
    info: function () {
      return JSON.stringify({
        platform: 'web', version: VERSION,
        tts: ttsState.ready, asr: asrState.available,
        storage: storeState.mode, secure: !insecure()
      });
    }
  };
})(window, document);

;
/* 말문 영어 — offline speaking course (no framework, no network) */
(function () {
  'use strict';

  var D = window.MALMUN || {};
  var ITEMS = (D.items || []).slice();
  var LEVELS = (D.levels || []).slice();
  var TEST = D.test || { questions: [] };
  var SCENARIOS = (D.scenarios || []).slice();
  var VERSION = (D.meta && D.meta.version) || '1.0.0';
  var LVNAME = {};
  LEVELS.forEach(function (l) { LVNAME[l.n] = l.name; });

  /* ---------------------------------------------------------------- utils */
  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function dateKey(d) {
    d = d || new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function dayNum(d) {
    d = d || new Date();
    return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
  }
  function keyOfDay(n) {
    var d = new Date(n * 86400000);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function pct(n, d) { return d ? Math.round(n / d * 100) : 0; }
  function shuffle(a) {
    a = a.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1)), t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }
  function plural(n) { return n + '문장'; }

  /* --------------------------------------------------- web bridge (web build) */
  /* 웹 브리지(web-bridge.js)가 보내는 안내를 앱 토스트로 보여 준다. */
  var WEB = (typeof window !== 'undefined' && window.MalmunNative) ? window.MalmunNative : null;
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('malmun:notice', function (e) {
      var t = e && e.detail && e.detail.text;
      if (t) toast(t);
    });
  }
  /* 마이크를 아예 쓸 수 없는 상황이면 키보드 입력으로 바로 넘어간다. */
  function webBlocked(code) {
    return code === 'unavailable' || code === 'permission' || code === 'insecure' || code === 'language';
  }
  function webAsrMissing() {
    return !!(WEB && WEB.cap && WEB.cap.asr === false);
  }

  /* ------------------------------------------------------- text normalising */
  var CONTR = {
    "i'm": 'i am', "it's": 'it is', "that's": 'that is', "what's": 'what is',
    "there's": 'there is', "here's": 'here is', "let's": 'let us', "don't": 'do not',
    "didn't": 'did not', "doesn't": 'does not', "can't": 'can not', "cannot": 'can not',
    "couldn't": 'could not', "wouldn't": 'would not', "isn't": 'is not', "aren't": 'are not',
    "wasn't": 'was not', "weren't": 'were not', "won't": 'will not', "i'll": 'i will',
    "we'll": 'we will', "you'll": 'you will', "they'll": 'they will', "i'd": 'i would',
    "you'd": 'you would', "he'd": 'he would', "she'd": 'she would',
    "i've": 'i have', "we've": 'we have', "you've": 'you have', "they've": 'they have',
    "we're": 'we are', "you're": 'you are', "they're": 'they are', "he's": 'he is',
    "she's": 'she is', "who's": 'who is', "how's": 'how is', "where's": 'where is',
    "gonna": 'going to', "wanna": 'want to', "gotta": 'got to', "kinda": 'kind of',
    "sorta": 'sort of', "cuz": 'because', "'cause": 'because', "lemme": 'let me',
    "gimme": 'give me', "dunno": 'do not know', "y'all": 'you all', "okey": 'okay',
    "ok": 'okay', "alright": 'all right', "ma'am": 'madam', "o'clock": 'o clock'
  };

  function tokens(s) {
    s = String(s == null ? '' : s).toLowerCase()
      .replace(/[\u2018\u2019\u02bc]/g, "'")
      .replace(/[\u201c\u201d]/g, '"');
    var raw = s.replace(/[^a-z0-9'\s]/g, ' ').split(/\s+/), out = [];
    for (var i = 0; i < raw.length; i++) {
      var w = raw[i].replace(/^'+|'+$/g, '');
      if (!w) continue;
      var ex = CONTR[w];
      if (ex) {
        ex.split(' ').forEach(function (x) { out.push(x); });
      } else {
        out.push(w);
      }
    }
    return out;
  }

  function lcsTable(a, b) {
    var n = a.length, m = b.length, dp = [], i, j;
    for (i = 0; i <= n; i++) { dp.push(new Array(m + 1)); for (j = 0; j <= m; j++) dp[i][j] = 0; }
    for (i = 1; i <= n; i++) {
      for (j = 1; j <= m; j++) {
        dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1
          : Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
    return dp;
  }

  /** Compare spoken text with a target. hit[] marks target words that were heard. */
  function compareText(target, heard) {
    var a = tokens(target), b = tokens(heard);
    var dp = lcsTable(a, b), i = a.length, j = b.length;
    var hit = new Array(a.length), bhit = new Array(b.length);
    for (i = 0; i < a.length; i++) hit[i] = false;
    for (j = 0; j < b.length; j++) bhit[j] = false;
    i = a.length; j = b.length;
    while (i > 0 && j > 0) {
      if (a[i - 1] === b[j - 1]) { hit[i - 1] = true; bhit[j - 1] = true; i--; j--; }
      else if (dp[i - 1][j] >= dp[i][j - 1]) i--; else j--;
    }
    var matched = 0;
    for (i = 0; i < hit.length; i++) if (hit[i]) matched++;
    var extra = [];
    for (j = 0; j < b.length; j++) if (!bhit[j]) extra.push(b[j]);
    return {
      words: a, heardWords: b, hit: hit, extra: extra,
      score: a.length ? matched / a.length : 0,
      matched: matched
    };
  }

  /** How much of the key blank phrase was said (0..1). */
  function blankCoverage(blank, heard) {
    var a = tokens(blank), b = tokens(heard);
    if (!a.length) return 0;
    var dp = lcsTable(a, b);
    return dp[a.length][b.length] / a.length;
  }

  /**
   * Score every recognizer candidate (up to 5). A learner passes by saying the
   * whole sentence (80%+ of its words) or just the key expression (80%+ of the
   * blank). Returns the best candidate with a word-level diff for feedback.
   */
  function judgeSentence(item, candidates) {
    var best = null;
    (candidates || []).forEach(function (heard) {
      if (!heard || !String(heard).trim()) return;
      var full = compareText(item.en, heard);
      var key = blankCoverage(item.blank, heard);
      var score = Math.max(full.score, key);
      var ok = key >= 0.8 || full.score >= 0.8;
      var almost = !ok && (key >= 0.5 || full.score >= 0.55);
      var rec = {
        heard: String(heard).trim(), full: full, key: key, score: score,
        ok: ok, almost: almost
      };
      if (!best || rec.score > best.score) best = rec;
    });
    return best;
  }

  /** Blank-aware diff: missing target words + extra heard words. */
  function diffHtml(item, res) {
    if (!res) return '';
    var html = '';
    var miss = [];
    res.full.words.forEach(function (w, i) { if (!res.full.hit[i]) miss.push(w); });
    if (miss.length) {
      html += '<div class="note-block"><div class="lbl">빠지거나 다른 단어</div><p>' +
        miss.map(function (w) { return '<b style="color:var(--no)">' + esc(w) + '</b>'; }).join(' · ') +
        '</p></div>';
    }
    if (res.full.extra.length) {
      html += '<div class="note-block"><div class="lbl">내가 더 말한 단어</div><p>' +
        res.full.extra.slice(0, 8).map(function (w) {
          return '<span style="color:var(--gold)">' + esc(w) + '</span>';
        }).join(' · ') + '</p></div>';
    }
    return html;
  }

  /* ----------------------------------------------------------------- store */
  var KEY = 'malmun.v1';
  function blankState() {
    return {
      v: 1, cards: {}, custom: [], days: {}, xp: 0,
      today: { d: '', ids: [] },
      stats: { tries: 0, right: 0 },
      settings: { level: 0, daily: 10, accent: 'en-US', rate: 1, dark: false, auto: true },
      rp: {}, onboarded: false, test: null
    };
  }
  var S = load();
  function nativeStore() {
    return (typeof window !== 'undefined' && window.AndroidStore) ? window.AndroidStore : null;
  }
  function load() {
    var s = blankState();
    try {
      var raw = null;
      try { raw = localStorage.getItem(KEY); } catch (e0) { raw = null; }
      if (!raw) {
        var ns = nativeStore();
        if (ns && typeof ns.get === 'function') { try { raw = ns.get() || null; } catch (e1) { raw = null; } }
      }
      if (raw) {
        var o = JSON.parse(raw);
        Object.keys(o).forEach(function (k) { s[k] = o[k]; });
        s.settings = Object.assign({}, blankState().settings, o.settings || {});
        s.cards = o.cards || {}; s.custom = o.custom || [];
        s.days = o.days || {}; s.rp = o.rp || {};
        s.today = o.today || { d: '', ids: [] };
        s.stats = o.stats || { tries: 0, right: 0 };
      }
    } catch (e) { /* first run */ }
    return s;
  }
  function save() {
    var json = JSON.stringify(S);
    try { localStorage.setItem(KEY, json); } catch (e) { }
    var ns = nativeStore();
    if (ns && typeof ns.put === 'function') { try { ns.put(json); } catch (e2) { } }
  }
  function clearAll() {
    try { localStorage.removeItem(KEY); } catch (e) { }
    var ns = nativeStore();
    if (ns && typeof ns.clear === 'function') { try { ns.clear(); } catch (e2) { } }
  }

  function rollToday() {
    var k = dateKey();
    if (S.today.d !== k) S.today = { d: k, ids: [] };
    return S.today;
  }
  function todayCount() { return rollToday().ids.length; }
  function markToday(id) {
    var t = rollToday();
    if (t.ids.indexOf(id) < 0) t.ids.push(id);
  }
  function dayStat(delta, ok) {
    var k = dateKey(), d = S.days[k] || { n: 0, ok: 0 };
    d.n += delta;
    if (ok) d.ok += 1;
    S.days[k] = d;
  }
  function streak() {
    var t = dayNum();
    var k = keyOfDay(t);
    if (!S.days[k]) { t = t - 1; k = keyOfDay(t); }
    var n = 0;
    while (S.days[k] && S.days[k].n > 0) { n++; t--; k = keyOfDay(t); }
    return n;
  }

  /* ------------------------------------------------------------------- xp */
  var BADGES = [
    { xp: 0, name: '첫 말문' }, { xp: 150, name: '말문이' }, { xp: 400, name: '수다쟁이' },
    { xp: 900, name: '회화 달인' }, { xp: 1800, name: '영어 스피커' }
  ];
  function badge() {
    var b = BADGES[0];
    for (var i = 0; i < BADGES.length; i++) if (S.xp >= BADGES[i].xp) b = BADGES[i];
    return b;
  }
  function addXp(n) { S.xp += n; }

  function allItems() { return ITEMS.concat(S.custom); }
  function itemById(id) {
    for (var i = 0; i < ITEMS.length; i++) if (ITEMS[i].id === id) return ITEMS[i];
    for (var j = 0; j < S.custom.length; j++) if (S.custom[j].id === id) return S.custom[j];
    return null;
  }
  function levelOk(it) { return S.settings.level === 0 || it.lv === S.settings.level; }
  function masteredCount(lv) {
    var n = 0;
    allItems().forEach(function (it) {
      if (lv && it.lv !== lv) return;
      var c = S.cards[it.id];
      if (c && c.reps >= 3) n++;
    });
    return n;
  }

  /* ------------------------------------------------------------------ tts */
  var TTS = (function () {
    var bridge = (typeof window !== 'undefined') ? window.AndroidTTS : null;
    var st = { ready: false, accent: S.settings.accent, rate: S.settings.rate, error: '', native: !!bridge };
    var poll = null;
    function sync() {
      if (!bridge || typeof bridge.status !== 'function') return;
      try {
        var o = JSON.parse(bridge.status() || '{}');
        st.ready = !!o.ready;
        st.accent = o.accent || st.accent;
        st.error = o.error || '';
        if (st.ready && poll) { clearInterval(poll); poll = null; }
      } catch (e) { }
    }
    function init() {
      if (!bridge) return;
      sync();
      if (!st.ready) {
        var n = 0;
        poll = setInterval(function () {
          sync();
          if (++n > 40 && poll) { clearInterval(poll); poll = null; }
        }, 300);
      }
    }
    function fallback(text, rate) {
      try {
        if (!('speechSynthesis' in window)) return false;
        var u = new SpeechSynthesisUtterance(text);
        u.lang = st.accent || 'en-US';
        u.rate = rate || 1;
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(u);
        return true;
      } catch (e) { return false; }
    }
    function speak(text, rate) {
      if (!text) return;
      var r = rate || S.settings.rate || 1;
      if (bridge && (st.ready || !st.error)) {
        try {
          if (typeof bridge.setAccent === 'function') bridge.setAccent(S.settings.accent || 'en-US');
          if (typeof bridge.speakAt === 'function') bridge.speakAt(text, r);
          else { if (typeof bridge.setRate === 'function') bridge.setRate(r); bridge.speak(text); }
          return;
        } catch (e) { }
      }
      if (!fallback(text, r) && bridge) {
        try { if (typeof bridge.setRate === 'function') bridge.setRate(r); bridge.speak(text); } catch (e2) { }
      }
    }
    function stop() {
      if (bridge) { try { bridge.stop(); } catch (e) { } }
      try { if ('speechSynthesis' in window) window.speechSynthesis.cancel(); } catch (e2) { }
    }
    return { init: init, speak: speak, stop: stop, state: st };
  })();

  /* ------------------------------------------------------------------- sr */
  var SR = (function () {
    var bridge = (typeof window !== 'undefined') ? window.AndroidSpeech : null;
    var st = { native: !!bridge, available: !!bridge, permission: true, listening: false, lastError: '' };
    var active = null, timer = null;

    function statusSync() {
      if (!bridge || typeof bridge.status !== 'function') return st;
      try {
        var o = JSON.parse(bridge.status() || '{}');
        st.available = !!o.available;
        st.permission = o.permission !== false;
      } catch (e) { }
      return st;
    }

    function finish(ok, payload) {
      if (!active) return;
      var a = active;
      active = null;
      st.listening = false;
      if (timer) { clearTimeout(timer); timer = null; }
      if (ok) a.resolve(payload); else a.reject(payload);
    }

    function start(lang, onPartial, onLevel) {
      statusSync();
      return new Promise(function (resolve, reject) {
        if (active) finish(false, { code: 'busy' });
        active = { resolve: resolve, reject: reject, partial: onPartial, level: onLevel };
        st.listening = true;
        st.lastError = '';
        if (bridge) {
          try { bridge.start(lang || S.settings.accent || 'en-US'); }
          catch (e) { finish(false, { code: 'start-failed' }); return; }
          timer = setTimeout(function () {
            try { bridge.cancel(); } catch (e2) { }
            finish(false, { code: 'timeout' });
          }, 16000);
        } else {
          var R = window.SpeechRecognition || window.webkitSpeechRecognition;
          if (!R) { finish(false, { code: 'unavailable' }); return; }
          var r = new R();
          r.lang = lang || 'en-US';
          r.maxAlternatives = 5;
          r.interimResults = true;
          r.continuous = false;
          r.onresult = function (ev) {
            var out = [], interim = '';
            for (var i = 0; i < ev.results.length; i++) {
              if (ev.results[i].isFinal) {
                for (var k = 0; k < ev.results[i].length; k++) out.push(ev.results[i][k].transcript);
              } else if (!interim) interim = ev.results[i][0].transcript;
            }
            if (interim && onPartial) onPartial(interim);
            if (out.length) finish(true, out);
          };
          r.onerror = function (e) { finish(false, { code: e.error || 'error' }); };
          r.onend = function () { if (active) finish(false, { code: 'no-result' }); };
          try { r.start(); } catch (e3) { finish(false, { code: 'start-failed' }); }
          timer = setTimeout(function () { try { r.stop(); } catch (e4) { } }, 16000);
        }
      });
    }

    function cancel() {
      if (bridge) { try { bridge.cancel(); } catch (e) { } }
      finish(false, { code: 'cancelled' });
    }

    window.__srEvent = function (e) {
      if (!e || !e.type) return;
      if (e.type === 'partial') {
        if (active && active.partial && e.text) active.partial(e.text);
        return;
      }
      if (e.type === 'rms') {
        if (active && active.level) active.level(e.level || 0);
        return;
      }
      if (e.type === 'begin' || e.type === 'ready' || e.type === 'speech') {
        if (active && active.state) active.state(e.type);
        return;
      }
      if (e.type === 'result') {
        finish(true, e.matches || []);
        return;
      }
      if (e.type === 'permission') {
        st.permission = !!e.granted;
        if (e.granted) {
          if (active && active.state) active.state('granted');
          return;
        }
        finish(false, { code: 'permission', canAsk: e.canAsk !== false });
        return;
      }
      if (e.type === 'error') {
        var code = e.code || 'error';
        st.lastError = code;
        finish(false, { code: code });
        return;
      }
      if (e.type === 'end' && active) {
        finish(false, { code: 'no-result' });
      }
    };

    return { start: start, cancel: cancel, state: st };
  })();

  function srErrorText(err) {
    var c = err && err.code;
    if (c === 'permission') return '마이크 권한이 필요해요. 허용하면 바로 다시 들을게요.';
    if (c === 'permission-blocked') return '마이크가 차단되어 있어요. 설정에서 허용해 주세요.';
    if (c === 'no-match' || c === 'no-result') return '잘 못 들었어요. 조용한 곳에서 또렷하게 다시 말해 주세요.';
    if (c === 'timeout') return '듣는 시간이 끝났어요. 다시 눌러 말해 주세요.';
    if (c === 'paused') return '잠시 멈췄어요. 마이크를 다시 눌러 말해 주세요.';
    if (c === 'busy') return '아직 듣는 중이에요. 잠시 후 다시 말해 주세요.';
    if (c === 'unavailable') return '이 브라우저에서 음성 인식을 사용할 수 없어요. 키보드로 입력하면 모든 학습을 그대로 할 수 있어요.';
    if (c === 'insecure') return '음성 인식은 https:// 주소에서만 열려요. https 주소로 다시 열거나 키보드로 입력해 주세요.';
    if (c === 'language') return '이 브라우저가 선택한 억양의 인식을 지원하지 않아요. 설정에서 US로 바꾸거나 키보드로 입력해 주세요.';
    if (c === 'start-failed') return '마이크를 시작하지 못했어요. 잠시 후 다시 누르거나 키보드로 입력해 주세요.';
    if (c === 'network') return '음성 인식 서버에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.';
    if (c === 'audio') return '마이크를 열지 못했어요. 다른 앱이 마이크를 쓰고 있는지 확인해 주세요.';
    return '음성이 인식되지 않았어요. 다시 한 번 말해 주세요.';
  }

  /* --------------------------------------------------------------- grading */
  function sm2(id, q) {
    var t = dayNum();
    var c = S.cards[id];
    if (!c) c = { ef: 2.5, reps: 0, interval: 0, due: t, lapses: 0, seen: 0, right: 0, last: 0 };
    c.seen += 1;
    if (q >= 3) {
      c.right += 1;
      if (c.reps === 0) c.interval = 1;
      else if (c.reps === 1) c.interval = 6;
      else c.interval = Math.max(1, Math.round(c.interval * c.ef));
      c.reps += 1;
    } else {
      c.reps = 0;
      c.interval = 1;
      c.lapses += 1;
    }
    c.ef = Math.max(1.3, c.ef + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)));
    c.due = t + c.interval;
    c.last = t;
    S.cards[id] = c;
    S.stats.tries += 1;
    if (q >= 3) S.stats.right += 1;
    markToday(id);
    dayStat(1, q >= 3);
    save();
    return c;
  }

  function buildQueue() {
    var t = dayNum(), due = [], fresh = [];
    allItems().forEach(function (it) {
      if (!levelOk(it)) return;
      var c = S.cards[it.id];
      if (!c) fresh.push(it);
      else if (c.due <= t) due.push(it);
    });
    due.sort(function (a, b) {
      var ca = S.cards[a.id], cb = S.cards[b.id];
      if (ca.due !== cb.due) return ca.due - cb.due;
      return cb.lapses - ca.lapses;
    });
    var goalLeft = Math.max(1, S.settings.daily - todayCount());
    var target = clamp(goalLeft, 3, 10);
    var picks = due.slice(0, target);
    var room = target - picks.length;
    if (room > 0) picks = picks.concat(shuffle(fresh).slice(0, room));
    return picks;
  }

  /* ------------------------------------------------------------- view state */
  var view = 'home';
  var sess = null, cur = null, rp = null, sh = null, tst = null, sheetOpen = false;
  var TABS = { home: 1, roleplay: 1, record: 1, settings: 1 };

  function newCur() {
    return {
      phase: 'ask', heard: '', matches: [], res: null, typed: false,
      hint: false, revealed: false, listening: false, live: '', level: 0
    };
  }

  /* --------------------------------------------------------------- toolbar */
  function markSvg() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5h16v10H9l-5 4z"/><path d="M8 9.5h8M8 12.5h5"/></svg>';
  }
  function backSvg() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>';
  }
  function playSvg() {
    return '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>';
  }
  function slowSvg() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
  }
  function micSvg() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg>';
  }
  function chevSvg() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>';
  }

  function renderBar() {
    var bar = $('#appbar');
    var titles = { study: '오늘의 학습', done: '학습 결과', welcome: '말문 영어', test: '레벨 테스트', rp: '실전 회화', shadow: '섀도잉' };
    var tabs = TABS[view];
    var html = '';
    if (tabs) {
      html += '<div class="brand"><div class="brand-mark">' + markSvg() + '</div>' +
        '<div class="brand-text"><b>말문 영어</b><span>입이 트이는 하루 ' + S.settings.daily + '문장</span></div></div>' +
        '<div class="spacer"></div>';
      var st = streak();
      if (st > 0) html += '<span class="chip warm">🔥 ' + st + '일</span>';
      html += '<span class="chip pri">' + esc(badge().name) + '</span>';
    } else {
      html += '<button class="icon-btn" data-act="back" aria-label="뒤로">' + backSvg() + '</button>' +
        '<b style="font-size:16px;letter-spacing:-.02em">' + esc(titles[view] || '말문 영어') + '</b>' +
        '<div class="spacer"></div>';
      if (view === 'study' && sess) {
        html += '<span class="chip">🔥 ' + streak() + '</span>';
      }
    }
    bar.innerHTML = html;
    var tabsEl = $('#tabs');
    if (tabs) {
      tabsEl.hidden = false;
      $$('#tabs .tab').forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-tab') === view);
      });
    } else {
      tabsEl.hidden = true;
    }
    var v = $('#view');
    if (v) v.classList.toggle('no-tabs', !tabs);
  }

  /* ------------------------------------------------------------------ home */
  function renderHome() {
    var today = todayCount(), goal = S.settings.daily;
    var left = Math.max(0, goal - today);
    var q = buildQueue();
    var lvLabel = S.settings.level === 0 ? '전체 레벨' : 'Lv.' + S.settings.level + ' ' + LVNAME[S.settings.level];
    var st = streak();
    var totalMastered = masteredCount(0);
    var h = '';

    h += '<section class="hero">' +
      '<div class="h-top"><span class="h-kicker">Today\'s speaking</span>' +
      '<span class="badge" style="background:rgba(255,255,255,.14);color:#EAF6EE">' + esc(lvLabel) + '</span></div>' +
      '<h1>' + (today === 0 ? '오늘 첫 문장을<br>말해 볼까요?' : (left === 0 ? '오늘 목표를<br>채웠어요!' : '한 문장만 더<br>말해 볼까요?')) + '</h1>' +
      '<p>' + (left === 0
        ? '복습으로 오늘 배운 표현을 단단하게 만들어요.'
        : '듣고, 따라 말하고, 바로 채점받는 회화 트레이닝.') + '</p>' +
      '<button class="h-cta" data-act="start">' + playSvg() +
      (left === 0 ? '약점 복습 시작' : '오늘의 학습 시작 · ' + Math.min(q.length || 3, 10) + '문장') + '</button>' +
      '<div class="h-goal"><div class="bar"><i style="width:' + pct(today, goal) + '%"></i></div>' +
      '<div class="meta"><span>오늘 ' + today + ' / ' + goal + '문장</span><span>' + (left === 0 ? '목표 달성' : left + '문장 남음') + '</span></div></div>' +
      '<div class="h-stats">' +
      '<div><b>' + st + '</b><span>연속 학습일</span></div>' +
      '<div><b>' + S.xp + '</b><span>경험치</span></div>' +
      '<div><b>' + totalMastered + '</b><span>익힌 문장</span></div>' +
      '</div></section>';

    h += '<div class="row wrap" style="gap:7px;margin:2px 0 14px">' +
      '<button class="chip ' + (S.settings.level === 0 ? 'pri' : '') + '" data-act="level" data-v="0">전체</button>';
    LEVELS.forEach(function (l) {
      h += '<button class="chip ' + (S.settings.level === l.n ? 'pri' : '') + '" data-act="level" data-v="' + l.n + '">Lv.' + l.n + ' ' + esc(l.tag) + '</button>';
    });
    h += '</div>';

    h += '<h2>바로 연습하기</h2>';
    h += '<button class="list-card" data-act="start">' +
      '<span class="ic">' + micSvg() + '</span><span class="tx"><b>오늘의 학습</b>' +
      '<span>' + (q.length ? q.length + '문장이 기다리고 있어요' : '새 문장을 준비했어요') + '</span></span>' +
      '<span class="go">' + chevSvg() + '</span></button>';
    h += '<button class="list-card" data-act="weak">' +
      '<span class="ic warm"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 3a6 6 0 0 0-6 6c0 4 3 5 3 8h6c0-3 3-4 3-8a6 6 0 0 0-6-6z"/><path d="M9 21h6"/></svg></span>' +
      '<span class="tx"><b>약점 표현 복습</b><span>' + weakItems().length + '개 표현을 다시 말해 봐요</span></span>' +
      '<span class="go">' + chevSvg() + '</span></button>';
    h += '<button class="list-card" data-act="shadow">' +
      '<span class="ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 12a8 8 0 1 1 8 8"/><path d="M4 12v4h4"/><path d="M9 9v6M12 7v10M15 9v6"/></svg></span>' +
      '<span class="tx"><b>섀도잉</b><span>0.8x·1.0x·1.2x로 듣고 따라 말하기</span></span>' +
      '<span class="go">' + chevSvg() + '</span></button>';
    h += '<button class="list-card" data-act="tab" data-tab="roleplay">' +
      '<span class="ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 5h16v10H9l-5 4z"/><path d="M8 9h8M8 12h5"/></svg></span>' +
      '<span class="tx"><b>실전 회화 롤플레이</b><span>카페·공항·호텔·협상 ' + SCENARIOS.length + '개 상황</span></span>' +
      '<span class="go">' + chevSvg() + '</span></button>';
    if (!S.test) {
      h += '<button class="list-card" data-act="test-intro">' +
        '<span class="ic warm"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 3h6v4H9z"/><path d="M7 5H5v16h14V5h-2"/><path d="M9 13l2 2 4-4"/></svg></span>' +
        '<span class="tx"><b>5문항 레벨 테스트</b><span>내 레벨을 먼저 확인해요</span></span>' +
        '<span class="go">' + chevSvg() + '</span></button>';
    }

    h += '<h2>레벨별 코스</h2><div class="levels">';
    LEVELS.forEach(function (l) {
      var total = 0, done = 0;
      allItems().forEach(function (it) {
        if (it.lv !== l.n) return;
        total++;
        var c = S.cards[it.id];
        if (c && c.reps >= 3) done++;
      });
      h += '<button class="lv-card ' + (S.settings.level === l.n ? 'on' : '') + '" data-act="level-start" data-v="' + l.n + '">' +
        '<span class="tick">✓</span><div class="n">LV.' + l.n + '</div><b>' + esc(l.name) + '</b>' +
        '<span>' + esc(l.desc) + '</span>' +
        '<div class="bar"><i style="width:' + pct(done, total) + '%"></i></div>' +
        '<div class="cnt">' + done + ' / ' + total + '문장 익힘</div></button>';
    });
    h += '</div>';

    if (S.custom.length) {
      h += '<div class="card" style="margin-top:14px"><div class="card-h"><b>나만의 문장</b><span>' + S.custom.length + '개</span></div>' +
        '<p class="lead" style="margin:0">내가 추가한 문장도 같은 방식으로 말하며 연습해요.</p>' +
        '<button class="btn ghost sm" style="margin-top:10px" data-act="tab" data-tab="record">기록에서 보기</button></div>';
    }
    return h;
  }

  /* --------------------------------------------------------------- welcome */
  var wstep = 0;
  function renderWelcome() {
    var h = '<section class="onboard">' +
      '<div class="mark">' + markSvg() + '</div>' +
      '<h1>말문 영어</h1>' +
      '<p>레벨별 문장을 듣고, 직접 말하고, 바로 채점받는<br>입이 트이는 영어 회화 트레이닝</p>' +
      '<div class="points">' +
      '<div class="pt"><span class="n">1</span><div>Lv.1 생존 패턴부터 Lv.5 비즈니스 협상까지 160문장</div></div>' +
      '<div class="pt"><span class="n">2</span><div>마이크로 말하면 실시간 인식 → 5개 후보를 모두 채점</div></div>' +
      '<div class="pt"><span class="n">3</span><div>SM-2 복습·연속 학습일·약점 표현으로 오래 기억</div></div>' +
      '</div>';
    if (wstep === 0) {
      h += '<button class="btn" data-act="welcome-test">5문항 레벨 테스트 받기</button>' +
        '<button class="btn ghost" style="margin-top:10px" data-act="welcome-pick">레벨 직접 선택하기</button>' +
        '<p class="kbd-note">시작 레벨은 설정에서 언제든 바꿀 수 있어요.</p>';
    } else {
      h += '<p class="tiny muted center" style="margin-bottom:10px">시작할 레벨을 골라 주세요</p>';
      h += '<div class="levels">';
      LEVELS.forEach(function (l) {
        h += '<button class="lv-card ' + (S.settings.level === l.n ? 'on' : '') + '" data-act="welcome-level" data-v="' + l.n + '">' +
          '<span class="tick">✓</span><div class="n">LV.' + l.n + '</div><b>' + esc(l.name) + '</b><span>' + esc(l.desc) + '</span></button>';
      });
      h += '</div><button class="btn" style="margin-top:14px" data-act="welcome-start">이 레벨로 시작하기</button>' +
        '<button class="btn ghost" style="margin-top:10px" data-act="welcome-test">레벨 테스트로 추천받기</button>';
    }
    h += '</section>';
    return h;
  }

  /* ------------------------------------------------------------------ test */
  function startTest() {
    tst = { i: 0, answers: [], picked: -1, done: false };
    view = 'test';
    render();
  }
  function renderTest() {
    var qs = TEST.questions || [];
    if (!tst) startTest();
    var h = '';
    if (tst.done) {
      var score = 0;
      tst.answers.forEach(function (a, i) { if (a === qs[i].answer) score++; });
      var rec = clamp(score, 1, 5);
      S.test = { score: score, level: rec, date: dateKey() };
      save();
      h += '<section class="onboard" style="padding-top:16px">' +
        '<div class="done-hero" style="padding:0 0 4px"><div class="ring" style="--p:' + (score / 5 * 100) + '%">' +
        '<b>' + score + ' / 5</b><span>정답</span></div></div>' +
        '<h1>Lv.' + rec + ' ' + esc(LVNAME[rec]) + ' 추천</h1>' +
        '<p>이 레벨에서 시작하면 딱 맞게 말문을 열 수 있어요.<br>언제든 설정에서 바꿀 수 있습니다.</p>' +
        '<button class="btn" data-act="test-apply" data-v="' + rec + '">Lv.' + rec + '로 시작하기</button>' +
        '<button class="btn ghost" style="margin-top:10px" data-act="test-retry">다시 테스트</button>' +
        '<button class="btn ghost" style="margin-top:10px" data-act="back">그냥 둘러보기</button></section>';
      return h;
    }
    var q = qs[tst.i];
    h += '<div class="test-prog">';
    for (var i = 0; i < qs.length; i++) h += '<i class="' + (i <= tst.i ? 'on' : '') + '"></i>';
    h += '</div>';
    h += '<p class="tiny muted" style="margin:0 0 4px">Q' + (tst.i + 1) + ' · 가장 자연스러운 표현을 골라 주세요</p>';
    h += '<h1 style="font-size:20px;line-height:1.5;margin:4px 0 18px">' + esc(q.ko) + '</h1>';
    q.options.forEach(function (o, oi) {
      var cls = 'test-opt';
      if (tst.picked >= 0) {
        if (oi === q.answer) cls += ' correct';
        else if (oi === tst.picked) cls += ' wrong';
      }
      h += '<button class="' + cls + '" data-act="test-pick" data-v="' + oi + '">' + esc(o) + '</button>';
    });
    if (tst.picked >= 0) {
      h += '<div class="result ' + (tst.picked === q.answer ? 'ok' : 'no') + '" style="margin-top:6px">' +
        '<div class="verdict"><span class="em">' + (tst.picked === q.answer ? '✓' : '✕') + '</span>' +
        (tst.picked === q.answer ? '정답이에요' : '정답은 ' + esc(q.options[q.answer])) + '</div>' +
        '<div class="note-block"><div class="lbl">해설</div><p>' + esc(q.explain) + '</p></div></div>' +
        '<button class="btn" style="margin-top:12px" data-act="test-next">' + (tst.i === qs.length - 1 ? '결과 보기' : '다음 문제') + '</button>';
    }
    return h;
  }

  /* ----------------------------------------------------------------- study */
  function startSession(list) {
    var q = list && list.length ? list.slice() : buildQueue();
    if (!q.length) {
      toast('지금 레벨의 문장을 모두 익혔어요. 레벨을 바꿔 보세요.');
      return;
    }
    sess = { q: q, i: 0, got: 0, total: q.length, retried: {}, xp0: S.xp, tries: 0 };
    cur = newCur();
    view = 'study';
    render();
  }

  function speakItem(rate) {
    if (!sess) return;
    var it = sess.q[sess.i];
    if (it) TTS.speak(it.en, rate);
  }

  function renderStudy() {
    if (!sess) { view = 'home'; return renderHome(); }
    var it = sess.q[sess.i];
    if (!it) { view = 'done'; return renderDone(); }
    var h = '';
    h += '<div class="study-top"><button class="icon-btn" data-act="quit" aria-label="학습 종료">✕</button>' +
      '<div class="prog"><i style="width:' + pct(sess.i, sess.q.length) + '%"></i></div>' +
      '<span class="cnt">' + (sess.i + 1) + ' / ' + sess.q.length + '</span></div>';

    h += '<div class="qcard"><div class="scene"><span class="dot"></span><span>Lv.' + it.lv + ' · ' + esc(it.scene || '회화') + '</span>' +
      (cur.hint ? '<span class="badge" style="margin-left:auto">힌트 사용</span>' : '') + '</div>' +
      '<p class="ko">' + esc(it.ko) + '</p></div>';

    h += '<div class="en-wrap"><p class="en">' + sentenceHtml(it, cur) + '</p>';
    if (cur.hint && cur.phase === 'ask') h += '<p class="en-hint">힌트: ' + esc(hintText(it.blank)) + '</p>';
    if (cur.live) h += '<p class="heard">듣는 중… <b id="liveText">' + esc(cur.live) + '</b></p>';
    else if (cur.matches.length) h += '<p class="heard">들은 문장: <b>' + esc(cur.matches[0]) + '</b></p>';
    h += '</div>';

    if (cur.phase === 'ask') {
      h += '<div class="mic-zone">' +
        '<button class="mic ' + (cur.listening ? 'live' : '') + '" data-act="mic" aria-label="마이크로 말하기">' + micSvg() + '</button>' +
        '<span class="mic-label">' + (cur.listening ? (cur.live ? '듣는 중…' : '이제 말해 보세요') : '눌러서 영어로 말하기') + '</span></div>' +
        '<div class="mini-actions">' +
        '<button data-act="speak">🔊 문장 듣기</button>' +
        '<button data-act="speak-slow">🐢 천천히</button>' +
        '<button data-act="type-toggle">⌨️ 키보드</button>' +
        '<button data-act="hint">💡 힌트</button>' +
        '</div>';
      if (cur.typed) {
        h += '<div class="input-row"><input id="typed" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="영어 문장 또는 빈칸 단어">' +
          '<button class="btn" data-act="submit-typed">확인</button></div>';
      }
      h += '<p class="center" style="margin:12px 0 0"><button class="link muted" data-act="reveal">잘 모르겠어요</button></p>';
      if (cur.error) {
        h += '<div class="card tight" style="margin-top:12px;border-color:var(--line)"><p class="muted tiny" style="margin:0 0 8px">' + esc(cur.error) + '</p>' +
          '<div class="btn-row"><button class="btn ghost sm" data-act="mic">마이크 다시 시도</button>' +
          (cur.error.indexOf('차단') >= 0 ? '<button class="btn ghost sm" data-act="open-settings">설정 열기</button>' : '') + '</div></div>';
      }
      h += '<p class="kbd-note">문장 전체를 말해도 되고, 빈칸 표현만 말해도 정답으로 인정해요.</p>';
    } else {
      h += renderStudyResult(it);
    }
    return h;
  }

  function renderStudyResult(it) {
    var r = cur.res;
    var cls = r && r.ok ? 'ok' : (r && r.almost ? 'almost' : 'no');
    var verdict = r && r.ok ? '정답이에요!' : (r && r.almost ? '거의 다 왔어요' : '다시 들어 볼까요?');
    var em = r && r.ok ? '✓' : (r && r.almost ? '≈' : '!');
    var h = '<div class="result ' + cls + '">' +
      '<div class="verdict"><span class="em">' + em + '</span>' + verdict +
      '<span class="pct">' + Math.round((r ? r.score : 0) * 100) + '% 일치</span></div>' +
      '<p class="answer">' + sentenceHtml(it, { phase: 'done', res: r }) + '</p>';
    if (r && r.heard) h += '<p class="heard2">들은 문장: ' + esc(r.heard) + '</p>';
    if (r && !r.ok && !cur.revealed) h += diffHtml(it, r);
    h += '<div class="note-block"><div class="lbl">뉘앙스</div><p>' + esc(it.nuance) + '</p></div>';
    if (it.alt) h += '<div class="note-block"><div class="lbl">비슷한 표현</div><p class="en-line">' + esc(it.alt) + '</p></div>';
    if (it.tip) h += '<div class="note-block"><div class="lbl">발음 팁</div><p>' + esc(it.tip) + '</p></div>';
    h += '<div class="play-row">' +
      '<button data-act="speak">' + playSvg() + ' 듣기</button>' +
      '<button data-act="speak-slow">' + slowSvg() + ' 0.8배속</button>' +
      (S.settings.accent !== 'en-GB' ? '<button data-act="accent-gb">🇬🇧 UK</button>' : '') +
      (S.settings.accent !== 'en-AU' ? '<button data-act="accent-au">🇦🇺 AU</button>' : '') +
      '</div></div>';
    h += '<button class="btn" style="margin-top:14px" data-act="next">' + (sess.i + 1 >= sess.q.length ? '결과 보기' : '다음 문장') + '</button>';
    return h;
  }

  function sentenceHtml(it, c) {
    var i = it.en.indexOf(it.blank);
    if (i < 0) return esc(it.en);
    var pre = it.en.slice(0, i), post = it.en.slice(i + it.blank.length);
    var cls = '';
    if (c.phase === 'done') {
      var r = c.res;
      cls = r && r.ok ? 'ok' : (r && r.almost ? '' : 'no');
    }
    var mid = c.phase === 'ask'
      ? '<span class="blank">' + esc(maskBlank(it.blank)) + '</span>'
      : '<span class="blank ' + cls + '">' + esc(it.blank) + '</span>';
    return esc(pre) + mid + esc(post);
  }

  function maskBlank(b) {
    return String(b).split(/\s+/).map(function (w) {
      var letters = w.replace(/[^A-Za-z']/g, '');
      if (letters.length <= 2) return letters.charAt(0) + '＿';
      return letters.charAt(0) + new Array(Math.min(letters.length, 9)).join('＿');
    }).join('  ');
  }
  function hintText(b) {
    return String(b).split(/\s+/).map(function (w) {
      return w.slice(0, Math.min(3, w.length)) + '…';
    }).join(' ');
  }

  function submitAnswer(candidates) {
    if (!sess) return;
    var it = sess.q[sess.i];
    var r = judgeSentence(it, candidates);
    if (!r) {
      cur.error = '음성이 인식되지 않았어요. 다시 말하거나 키보드로 입력해 주세요.';
      cur.listening = false;
      cur.live = '';
      render();
      return;
    }
    cur.res = r;
    cur.matches = candidates.slice(0, 5);
    cur.phase = 'done';
    cur.listening = false;
    cur.live = '';
    cur.error = '';
    var q = r.ok ? (cur.hint || cur.revealed ? 3 : (r.almost ? 4 : 5)) : 2;
    sess.tries += 1;
    if (r.ok) {
      sess.got += 1;
      addXp(cur.hint ? 6 : 10);
    } else {
      addXp(2);
      if (!sess.retried[it.id]) { sess.retried[it.id] = 1; sess.q.push(it); }
    }
    sm2(it.id, q);
    cur.quality = q;
    save();
    render();
    if (S.settings.auto) TTS.speak(it.en);
  }

  function nextCard() {
    if (cur.listening) SR.cancel();
    if (!sess) return;
    sess.i += 1;
    cur = newCur();
    if (sess.i >= sess.q.length) { view = 'done'; render(); return; }
    render();
  }

  function renderDone() {
    var total = sess ? sess.total : 0;
    var got = sess ? sess.got : 0;
    var tries = sess ? sess.tries : 0;
    var acc = pct(got, tries || total);
    var today = todayCount(), goal = S.settings.daily;
    var h = '<section class="done-hero">' +
      '<div class="ring" style="--p:' + pct(today, goal) + '%"><div><b>' + today + '</b><span>/ ' + goal + '문장</span></div></div>' +
      '<h1>' + (today >= goal ? '오늘 목표 달성!' : '좋아요, 계속 말해 봐요') + '</h1>' +
      '<p>' + (today >= goal ? '연속 학습일 ' + streak() + '일 · ' + esc(badge().name) : '조금만 더 하면 오늘 목표를 채워요.') + '</p>' +
      '</section>';
    h += '<div class="summary"><div><b>' + total + '</b><span>푼 문장</span></div>' +
      '<div><b>' + got + '</b><span>정답</span></div>' +
      '<div><b>' + acc + '%</b><span>정답률</span></div></div>';
    var earned = sess ? Math.max(0, S.xp - sess.xp0) : 0;
    if (total && got === total) {
      h += '<div class="card tight"><div class="row"><span class="badge">완벽해요</span><span class="tiny muted">모든 문장을 한 번에 맞혔어요</span></div></div>';
    }
    if (earned) {
      h += '<p class="center tiny muted" style="margin:0 0 12px">이번 학습으로 +' + earned + ' XP</p>';
    }
    h += '<button class="btn" data-act="start">한 번 더 학습하기</button>' +
      '<button class="btn ghost" style="margin-top:10px" data-act="shadow">섀도잉으로 다듬기</button>' +
      '<button class="btn ghost" style="margin-top:10px" data-act="tab" data-tab="roleplay">실전 회화로 가기</button>' +
      '<button class="btn ghost" style="margin-top:10px" data-act="home">홈으로</button>';
    return h;
  }

  function weakItems() {
    var arr = [];
    allItems().forEach(function (it) {
      var c = S.cards[it.id];
      if (!c) return;
      if (c.lapses > 0 || c.reps < 3) arr.push({ it: it, c: c });
    });
    arr.sort(function (a, b) {
      if (b.c.lapses !== a.c.lapses) return b.c.lapses - a.c.lapses;
      return a.c.reps - b.c.reps;
    });
    return arr.map(function (x) { return x.it; });
  }

  /* -------------------------------------------------------------- roleplay */
  function renderRoleplay() {
    var h = '<h1>실전 회화</h1><p class="lead">상대의 말을 듣고 내가 영어로 응답해요. 음성과 키보드 모두 됩니다.</p>';
    var byLv = {};
    SCENARIOS.forEach(function (sc) {
      (byLv[sc.lv] = byLv[sc.lv] || []).push(sc);
    });
    [1, 2, 3, 4, 5].forEach(function (lv) {
      if (!byLv[lv]) return;
      h += '<h2 style="margin-top:18px">Lv.' + lv + ' · ' + esc(LVNAME[lv]) + '</h2>';
      byLv[lv].forEach(function (sc) {
        var best = S.rp[sc.id];
        h += '<button class="list-card" data-act="rp-open" data-v="' + sc.id + '">' +
          '<span class="ic">' + micSvg() + '</span>' +
          '<span class="tx"><b>' + esc(sc.title) + '</b><span>' + esc(sc.place) + ' · ' + sc.turns.length + '턴' +
          (best != null ? ' · 최고 ' + best + '%' : '') + '</span></span>' +
          '<span class="go">' + chevSvg() + '</span></button>';
      });
    });
    return h;
  }

  function rpOpen(id) {
    var sc = null;
    SCENARIOS.forEach(function (s) { if (s.id === id) sc = s; });
    if (!sc) return;
    rp = { sc: sc, i: 0, tries: 0, score: 0, turns: [], phase: 'npc', heard: '', res: null, listening: false, live: '', error: '', done: false };
    view = 'rp';
    render();
    speakNpc();
  }

  function speakNpc() {
    if (!rp) return;
    var t = rp.sc.turns[rp.i];
    if (t) TTS.speak(t.npc);
  }

  function renderRp() {
    if (!rp) { view = 'roleplay'; return renderRoleplay(); }
    var sc = rp.sc, n = sc.turns.length;
    var h = '<div class="rp-head"><button class="icon-btn" data-act="rp-exit" aria-label="나가기">✕</button>' +
      '<div class="prog"><i style="width:' + pct(rp.i, n) + '%"></i></div>' +
      '<span class="cnt">' + Math.min(rp.i + 1, n) + ' / ' + n + '</span></div>';
    h += '<div class="rp-scene"><div class="k">ROLE PLAY · LV.' + sc.lv + '</div><b>' + esc(sc.title) + '</b><p>' + esc(sc.desc) + '</p></div>';

    h += '<div class="chat" id="chat">';
    for (var i = 0; i < rp.i; i++) {
      var t = sc.turns[i], r = rp.turns[i];
      h += '<div class="bubble npc"><div class="who">' + esc(sc.role) + '</div><p class="line">' + esc(t.npc) + '</p>' +
        '<p class="tr">' + esc(t.npcKo) + '</p></div>';
      h += '<div class="bubble me"><div class="who">나</div><p class="line">' + esc(r.heard) + '</p></div>';
      h += '<div class="rp-feedback ' + (r.ok ? 'ok' : (r.almost ? 'almost' : 'no')) + '">' +
        '<b>' + (r.ok ? '좋아요! 자연스러워요' : (r.almost ? '거의 맞았어요' : '이렇게 말해 보세요')) + '</b>' +
        (r.ok ? '' : '<div class="model">' + esc(t.model) + '</div>') + '</div>';
    }
    if (!rp.done) {
      var curT = sc.turns[rp.i];
      h += '<div class="bubble npc"><div class="who">' + esc(sc.role) + '</div><p class="line">' + esc(curT.npc) + '</p>' +
        '<p class="tr">' + esc(curT.npcKo) + '</p>' +
        '<div class="tools"><button data-act="rp-speak">' + playSvg() + ' 듣기</button>' +
        '<button data-act="rp-slow">' + slowSvg() + ' 천천히</button></div></div>';
      if (rp.phase === 'answered' && rp.res) {
        h += '<div class="bubble me"><div class="who">나</div><p class="line">' + esc(rp.heard) + '</p></div>';
        h += '<div class="rp-feedback ' + (rp.res.ok ? 'ok' : (rp.res.almost ? 'almost' : 'no')) + '">' +
          '<b>' + (rp.res.ok ? '좋아요! 대화가 이어져요' : (rp.res.almost ? '거의 맞았어요' : '이렇게 말해 보세요')) + '</b>' +
          (rp.res.ok ? '' : '<div class="model">' + esc(curT.model) + '</div>') +
          (rp.res.ok ? '' : '<div style="margin-top:6px;font-size:12px">힌트: ' + esc(curT.hint) + '</div>') + '</div>';
        h += '<button class="btn" style="margin:6px 0 12px" data-act="rp-next">' + (rp.i + 1 >= n ? '대화 마치기' : '다음 대사') + '</button>';
      } else {
        h += '<div class="rp-input">' +
          '<button class="mic ' + (rp.listening ? 'live' : '') + '" data-act="rp-mic" aria-label="마이크">' + micSvg() + '</button>' +
          '<input id="rpText" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="' + (rp.listening ? '듣는 중…' : '영어로 응답하기') + '">' +
          '<button class="send" data-act="rp-send" aria-label="보내기"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12l16-8-6 16-3-6z"/></svg></button></div>';
        if (rp.live) h += '<p class="heard" style="text-align:center">' + esc(rp.live) + '</p>';
        if (rp.error) h += '<div class="rp-feedback no"><b>' + esc(rp.error) + '</b></div>';
        h += '<p class="center" style="margin:2px 0 10px"><button class="link muted" data-act="rp-show">정답 보기</button></p>';
      }
    }
    h += '</div>';

    if (rp.done) {
      var p = Math.round(rp.score / n * 100);
      var best = S.rp[sc.id] || 0;
      if (p > best) { S.rp[sc.id] = p; save(); }
      h += '<div class="card"><div class="card-h"><b>대화 완료</b><span>최고 ' + Math.max(best, p) + '%</span></div>' +
        '<div class="summary" style="margin:6px 0 0"><div><b>' + p + '%</b><span>정확도</span></div>' +
        '<div><b>' + rp.score + '</b><span>획득 턴</span></div><div><b>' + n + '</b><span>전체 턴</span></div></div></div>' +
        '<button class="btn" data-act="rp-again">다시 대화하기</button>' +
        '<button class="btn ghost" style="margin-top:10px" data-act="tab" data-tab="roleplay">다른 상황 고르기</button>';
    }
    return h;
  }

  function rpSubmit(candidates) {
    if (!rp || rp.phase === 'answered') return;
    var t = rp.sc.turns[rp.i];
    var res = rpJudge(t, candidates);
    if (!res) { rp.error = '잘 못 들었어요. 다시 말하거나 키보드로 입력해 주세요.'; render(); return; }
    rp.heard = res.heard;
    rp.res = res;
    rp.phase = 'answered';
    rp.listening = false;
    rp.live = '';
    rp.error = '';
    rp.turns[rp.i] = res;
    if (res.ok) rp.score += 1;
    else if (res.almost) rp.score += 0.5;
    addXp(res.ok ? 8 : 3);
    save();
    render();
  }

  function rpJudge(turn, candidates) {
    var best = null;
    var need = turn.need || [];
    (candidates || []).forEach(function (heard) {
      if (!heard || !String(heard).trim()) return;
      var hw = tokens(heard).join(' ');
      var hit = 0;
      need.forEach(function (phrase) {
        var pt = tokens(phrase).join(' ');
        if (pt && hw.indexOf(pt) >= 0) hit++;
      });
      var cov = need.length ? hit / need.length : 0;
      var model = compareText(turn.model, heard);
      var score = Math.max(cov, model.score);
      var rec = {
        heard: String(heard).trim(), ok: cov >= 0.99 || model.score >= 0.8,
        almost: !(cov >= 0.99 || model.score >= 0.8) && (cov >= 0.5 || model.score >= 0.55),
        score: score
      };
      if (!best || rec.score > best.score) best = rec;
    });
    return best;
  }

  /* -------------------------------------------------------------- shadowing */
  function startShadow() {
    var pool = allItems().filter(levelOk);
    if (!pool.length) pool = allItems();
    sh = { list: shuffle(pool).slice(0, 6), i: 0, phase: 'ask', heard: '', res: null, listening: false, live: '', error: '' };
    view = 'shadow';
    render();
    TTS.speak(sh.list[0].en);
  }

  function renderShadow() {
    if (!sh) { view = 'home'; return renderHome(); }
    var it = sh.list[sh.i];
    var h = '<div class="study-top"><button class="icon-btn" data-act="quit">✕</button>' +
      '<div class="prog"><i style="width:' + pct(sh.i, sh.list.length) + '%"></i></div>' +
      '<span class="cnt">' + (sh.i + 1) + ' / ' + sh.list.length + '</span></div>';
    h += '<p class="lead" style="margin:0 0 10px">문장을 듣고, 원어민 속도에 맞춰 그대로 따라 말해 보세요.</p>';
    h += '<div class="en-wrap"><div class="scene"><span class="dot"></span><span>Lv.' + it.lv + ' · ' + esc(it.scene) + '</span></div>' +
      '<p class="en">' + esc(it.en) + '</p>' +
      '<p class="lead" style="margin:10px 0 0">' + esc(it.ko) + '</p>' +
      (sh.live ? '<p class="heard">듣는 중… <b>' + esc(sh.live) + '</b></p>' : '') + '</div>';
    h += '<div class="play-row" style="margin-top:12px;justify-content:center">' +
      '<button data-act="sh-play" data-v="1">' + playSvg() + ' 1.0x</button>' +
      '<button data-act="sh-play" data-v="0.8">' + slowSvg() + ' 0.8x</button>' +
      '<button data-act="sh-play" data-v="1.2">🔊 1.2x</button></div>';
    h += '<div class="row wrap" style="justify-content:center;gap:6px;margin-top:10px">' +
      '<button class="chip ' + (S.settings.accent === 'en-US' ? 'pri' : '') + '" data-act="accent" data-v="en-US">🇺🇸 US</button>' +
      '<button class="chip ' + (S.settings.accent === 'en-GB' ? 'pri' : '') + '" data-act="accent" data-v="en-GB">🇬🇧 UK</button>' +
      '<button class="chip ' + (S.settings.accent === 'en-AU' ? 'pri' : '') + '" data-act="accent" data-v="en-AU">🇦🇺 AU</button></div>';
    if (sh.phase === 'ask') {
      h += '<div class="mic-zone"><button class="mic ' + (sh.listening ? 'live' : '') + '" data-act="sh-mic">' + micSvg() + '</button>' +
        '<span class="mic-label">' + (sh.listening ? '듣는 중…' : '듣고 그대로 따라 말하기') + '</span></div>';
      if (sh.error) h += '<p class="center tiny" style="color:var(--no)">' + esc(sh.error) + '</p>';
    } else {
      var r = sh.res;
      h += '<div class="result ' + (r.ok ? 'ok' : 'almost') + '" style="margin-top:14px">' +
        '<div class="verdict"><span class="em">' + (r.ok ? '✓' : '≈') + '</span>' + (r.ok ? '훌륭해요!' : '조금 더 또렷하게') +
        '<span class="pct">' + Math.round(r.score * 100) + '% 일치</span></div>' +
        '<p class="heard2">들은 문장: ' + esc(r.heard) + '</p>' + diffHtml(it, r) + '</div>';
      h += '<button class="btn" style="margin-top:12px" data-act="sh-next">' + (sh.i + 1 >= sh.list.length ? '마치기' : '다음 문장') + '</button>';
    }
    return h;
  }

  /* ---------------------------------------------------------------- record */
  function renderRecord() {
    var st = streak(), today = todayCount(), goal = S.settings.daily;
    var totalSeen = 0, mastered = 0;
    allItems().forEach(function (it) {
      var c = S.cards[it.id];
      if (c) { totalSeen++; if (c.reps >= 3) mastered++; }
    });
    var acc = pct(S.stats.right, S.stats.tries);
    var h = '<h1>학습 기록</h1><p class="lead">말한 만큼 쌓이는 기록이에요.</p>';
    h += '<div class="card"><div class="row"><div class="grow"><div class="card-h" style="margin:0"><b>' + esc(badge().name) + '</b><span>' + S.xp + ' XP</span></div>' +
      '<p class="lead" style="margin:4px 0 0">' + (BADGES[BADGES.length - 1].xp - S.xp > 0 ? '다음 배지까지 ' + (nextBadgeXp() - S.xp) + ' XP' : '최고 배지 달성!') + '</p></div>' +
      '<span class="badge gold">🔥 ' + st + '일</span></div>' +
      '<div class="prog" style="margin-top:12px"><i style="width:' + clamp(pct(S.xp, nextBadgeXp()), 0, 100) + '%"></i></div></div>';
    h += '<div class="stat-grid">' +
      '<div class="stat"><b>' + today + '</b><span>오늘 말한 문장</span><div class="sub2">목표 ' + goal + '문장</div></div>' +
      '<div class="stat"><b>' + mastered + '</b><span>익힌 문장 (3회+)</span><div class="sub2">전체 ' + allItems().length + '문장</div></div>' +
      '<div class="stat"><b>' + acc + '%</b><span>누적 정답률</span><div class="sub2">' + S.stats.tries + '회 시도</div></div>' +
      '<div class="stat"><b>' + totalSeen + '</b><span>학습한 문장</span><div class="sub2">' + S.custom.length + '개 직접 추가</div></div></div>';

    h += '<h2>최근 7일</h2><div class="card"><div class="week">';
    for (var i = 6; i >= 0; i--) {
      var d = new Date(); d.setDate(d.getDate() - i);
      var k = dateKey(d), n = S.days[k] ? S.days[k].n : 0;
      var hgt = clamp(6 + n * 8, 4, 84);
      var lab = ['일', '월', '화', '수', '목', '금', '토'][d.getDay()];
      h += '<div class="d ' + (n ? 'on' : '') + '"><i style="height:' + hgt + '%"></i><span>' + lab + '</span></div>';
    }
    h += '</div></div>';

    h += '<h2>레벨 진행</h2><div class="card">';
    LEVELS.forEach(function (l) {
      var total = 0, done = 0;
      allItems().forEach(function (it) {
        if (it.lv !== l.n) return;
        total++;
        var c = S.cards[it.id];
        if (c && c.reps >= 3) done++;
      });
      h += '<div style="margin-bottom:12px"><div class="row" style="justify-content:space-between;font-size:12.5px;margin-bottom:5px">' +
        '<span>Lv.' + l.n + ' ' + esc(l.name) + '</span><span class="muted">' + done + '/' + total + '</span></div>' +
        '<div class="prog"><i style="width:' + pct(done, total) + '%"></i></div></div>';
    });
    h += '</div>';

    var weak = weakItems().slice(0, 6);
    h += '<h2>약점 표현</h2>';
    if (!weak.length) {
      h += '<div class="card"><p class="lead" style="margin:0">아직 약점으로 기록된 표현이 없어요. 학습을 시작하면 자동으로 모아 드려요.</p></div>';
    } else {
      h += '<div class="card">';
      weak.forEach(function (it) {
        var c = S.cards[it.id];
        h += '<div class="weak-row"><div class="tx"><b>' + esc(it.en) + '</b><span>' + esc(it.ko) + '</span></div>' +
          '<span class="n">' + (c.lapses ? c.lapses + '회 틀림' : c.reps + '회 학습') + '</span></div>';
      });
      h += '</div><button class="btn soft" data-act="weak">약점 표현만 다시 말하기</button>';
    }

    h += '<h2>나만의 문장</h2>';
    if (!S.custom.length) {
      h += '<div class="card"><p class="lead" style="margin:0 0 10px">자주 쓰는 내 문장을 추가해 같은 방식으로 연습해 보세요.</p>' +
        '<button class="btn ghost sm" data-act="custom-open">문장 추가</button></div>';
    } else {
      h += '<div class="card">';
      S.custom.forEach(function (it, idx) {
        h += '<div class="weak-row"><div class="tx"><b>' + esc(it.en) + '</b><span>' + esc(it.ko) + '</span></div>' +
          '<button class="link danger" data-act="custom-del" data-v="' + esc(it.id) + '">삭제</button></div>';
      });
      h += '</div><button class="btn ghost sm" data-act="custom-open">문장 추가</button>';
    }
    return h;
  }

  function nextBadgeXp() {
    for (var i = 0; i < BADGES.length; i++) if (S.xp < BADGES[i].xp) return BADGES[i].xp;
    return BADGES[BADGES.length - 1].xp;
  }

  /* -------------------------------------------------------------- settings */
  function renderSettings() {
    var h = '<h1>설정</h1><p class="lead">학습 강도와 발음, 음성 인식을 내 방식대로 맞춰요.</p>';
    h += '<div class="card"><div class="card-h"><b>학습 레벨</b><span>' + (S.settings.level === 0 ? '전체' : 'Lv.' + S.settings.level) + '</span></div>' +
      '<div class="row wrap" style="gap:6px">' +
      '<button class="chip ' + (S.settings.level === 0 ? 'pri' : '') + '" data-act="level" data-v="0">전체</button>';
    LEVELS.forEach(function (l) {
      h += '<button class="chip ' + (S.settings.level === l.n ? 'pri' : '') + '" data-act="level" data-v="' + l.n + '">Lv.' + l.n + '</button>';
    });
    h += '</div><p class="lead" style="margin:10px 0 0">' + (S.settings.level === 0 ? '모든 레벨에서 오늘의 문장을 골라요.' : 'Lv.' + S.settings.level + ' ' + esc(LVNAME[S.settings.level]) + ' 문장만 연습해요.') + '</p></div>';

    h += '<div class="card">' +
      '<div class="set-row"><div class="tx"><b>하루 목표</b><span>오늘 말할 문장 수</span></div>' +
      '<div class="seg">' + [10, 20, 30].map(function (n) {
        return '<button class="' + (S.settings.daily === n ? 'on' : '') + '" data-act="goal" data-v="' + n + '">' + n + '</button>';
      }).join('') + '</div></div>' +
      '<div class="set-row"><div class="tx"><b>발음 억양</b><span>미국 · 영국 · 호주식</span></div>' +
      '<div class="seg">' + [['en-US', 'US'], ['en-GB', 'UK'], ['en-AU', 'AU']].map(function (a) {
        return '<button class="' + (S.settings.accent === a[0] ? 'on' : '') + '" data-act="accent" data-v="' + a[0] + '">' + a[1] + '</button>';
      }).join('') + '</div></div>' +
      '<div class="set-row"><div class="tx"><b>재생 속도</b><span>학습 기본 속도</span></div>' +
      '<div class="seg">' + [[0.8, '0.8x'], [1, '1.0x'], [1.2, '1.2x']].map(function (r) {
        return '<button class="' + (S.settings.rate === r[0] ? 'on' : '') + '" data-act="rate" data-v="' + r[0] + '">' + r[1] + '</button>';
      }).join('') + '</div></div>' +
      '<div class="set-row"><div class="tx"><b>정답 후 자동 재생</b><span>원어민 발음을 바로 들려줘요</span></div>' +
      '<button class="switch ' + (S.settings.auto ? 'on' : '') + '" data-act="auto" aria-label="자동 재생"><i></i></button></div>' +
      '<div class="set-row"><div class="tx"><b>다크 모드</b><span>어두운 곳에서 눈이 편하게</span></div>' +
      '<button class="switch ' + (S.settings.dark ? 'on' : '') + '" data-act="dark" aria-label="다크 모드"><i></i></button></div>' +
      '</div>';

    var isWeb = !!WEB;
    h += '<div class="card"><div class="card-h"><b>음성</b><span>' + (isWeb ? '브라우저 엔진' : '기기 엔진') + '</span></div>' +
      '<p class="lead" style="margin:0 0 10px">' + (isWeb
        ? '발음은 브라우저 TTS, 인식은 브라우저 음성 인식을 써요. 녹음 파일은 저장하지 않아요.'
        : '발음은 기기의 TTS, 인식은 기기의 음성 인식 엔진을 써요. 녹음 파일은 저장하지 않아요.') + '</p>' +
      (isWeb && WEB.cap && WEB.cap.asr === false
        ? '<p class="lead" style="margin:0 0 10px;color:var(--accent)">이 브라우저는 음성 인식을 지원하지 않아 키보드로 학습해요. 크롬·사파리 최신 버전에서 마이크를 쓸 수 있어요.</p>'
        : '') +
      '<div class="btn-row"><button class="btn ghost sm" data-act="tts-test">발음 테스트</button>' +
      '<button class="btn ghost sm" data-act="mic-test">마이크 테스트</button></div></div>';

    h += '<div class="card"><div class="card-h"><b>문장·데이터</b></div>' +
      '<button class="btn ghost sm" data-act="custom-open">나만의 문장 추가</button>' +
      '<button class="btn ghost sm" style="margin-left:8px" data-act="guide">사용 안내</button>' +
      '<button class="btn ghost sm" style="margin-top:10px;color:var(--no)" data-act="reset">학습 기록 초기화</button></div>';

    h += '<p class="center tiny muted" style="margin:18px 0 0">말문 영어 v' + VERSION + ' · ' + (isWeb ? '웹 버전' : '오프라인 학습 앱') + '<br>문장 160개 · 회화 9상황 · 개인정보 수집 없음</p>';
    return h;
  }

  /* ---------------------------------------------------------------- sheets */
  function openSheet(html) {
    var el = $('#sheet');
    $('#sheetPanel').innerHTML = html;
    el.hidden = false;
    el.style.display = 'flex';
    sheetOpen = true;
  }
  function closeSheet() {
    var el = $('#sheet');
    if (!el) return;
    el.style.display = 'none';
    el.hidden = true;
    $('#sheetPanel').innerHTML = '';
    sheetOpen = false;
  }
  function sheetCustom() {
    openSheet('<div class="grab"></div><h2>나만의 문장 추가</h2>' +
      '<p class="sub">내가 자주 쓰는 문장을 넣으면 빈칸 말하기로 연습할 수 있어요.</p>' +
      '<label class="field-label">영어 문장</label>' +
      '<input class="field" id="cEn" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Could you send me the file?">' +
      '<label class="field-label">한국어 뜻</label>' +
      '<input class="field" id="cKo" type="text" placeholder="파일을 보내 주시겠어요?">' +
      '<label class="field-label">메모 (선택)</label>' +
      '<input class="field" id="cMemo" type="text" placeholder="상사에게 쓰는 공손한 표현">' +
      '<div class="btn-row" style="margin-top:6px"><button class="btn ghost" data-act="sheet-close">취소</button>' +
      '<button class="btn" data-act="custom-save">추가하기</button></div>');
  }
  function sheetGuide() {
    openSheet('<div class="grab"></div><h2>사용 안내</h2>' +
      '<p class="sub">말문 영어를 200% 쓰는 방법</p>' +
      '<div class="note-block"><div class="lbl">1. 듣고 말하기</div><p>한국어 뜻을 보고 영어로 말해요. 문장 전체를 말해도 되고, 빈칸 표현만 말해도 정답으로 인정해요. 마이크가 어려우면 키보드로 입력하세요.</p></div>' +
      '<div class="note-block"><div class="lbl">2. 채점</div><p>최대 5개의 인식 후보를 모두 비교해 단어 일치율 80% 이상이면 정답이에요. 틀리면 빠진 단어와 내가 더 말한 단어를 보여 드려요.</p></div>' +
      '<div class="note-block"><div class="lbl">3. 복습</div><p>SM-2 간격 반복으로 맞힌 문장은 점점 뜸하게, 틀린 문장은 자주 다시 물어봐요. 약점 표현은 기록 탭에서 모아 볼 수 있어요.</p></div>' +
      '<div class="note-block"><div class="lbl">4. 음성·개인정보</div><p>발음은 기기의 TTS, 인식은 기기의 음성 인식 서비스를 사용해요. 앱은 녹음을 저장하지 않고, 학습 기록만 기기 안에 보관합니다. 마이크 권한을 거부해도 키보드로 모든 학습이 가능해요.</p></div>' +
      '<button class="btn" style="margin-top:14px" data-act="sheet-close">확인</button>');
  }
  function sheetPermission() {
    openSheet('<div class="grab"></div><h2>마이크 권한이 필요해요</h2>' +
      '<p class="sub">말하기 연습을 하려면 마이크를 허용해 주세요. 허용하면 바로 다시 들을 수 있어요.</p>' +
      '<div class="note-block"><div class="lbl">이렇게 하세요</div><p>1. 아래 <b>다시 요청</b>을 눌러 허용해 주세요.<br>2. 창이 뜨지 않으면 <b>설정 열기</b> → 권한 → 마이크를 허용해 주세요.</p></div>' +
      '<div class="btn-row" style="margin-top:12px"><button class="btn ghost" data-act="sheet-close">닫기</button>' +
      '<button class="btn" data-act="perm-retry">다시 요청</button></div>' +
      '<button class="btn ghost" style="margin-top:10px" data-act="open-settings">설정 열기</button>');
  }

  /* -------------------------------------------------------------- renderer */
  function render() {
    var V = $('#view');
    var html = '';
    if (view === 'home') html = renderHome();
    else if (view === 'study') html = renderStudy();
    else if (view === 'done') html = renderDone();
    else if (view === 'welcome') html = renderWelcome();
    else if (view === 'test') html = renderTest();
    else if (view === 'roleplay') html = renderRoleplay();
    else if (view === 'rp') html = renderRp();
    else if (view === 'shadow') html = renderShadow();
    else if (view === 'record') html = renderRecord();
    else if (view === 'settings') html = renderSettings();
    else html = renderHome();
    V.innerHTML = html;
    renderBar();
    if (view === 'study' && cur && cur.typed) {
      var inp = $('#typed');
      if (inp) {
        inp.focus();
        inp.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { e.preventDefault(); typedSubmit(); }
        });
      }
    }
  }

  /* ----------------------------------------------------------------- toast */
  var toastTimer = null;
  function toast(msg) {
    var t = $('#toast');
    if (!t) return;
    t.hidden = false;
    t.textContent = msg;
    t.className = 'toast on';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.className = 'toast'; t.hidden = true; }, 2600);
  }

  /* --------------------------------------------------------------- actions */
  /** Live recognizer text without re-rendering (keeps the mic animation alive). */
  function showLive(text) {
    var el = $('#liveText');
    if (!el) {
      var wrap = $('.en-wrap');
      if (!wrap) return;
      var p = document.createElement('p');
      p.className = 'heard';
      p.innerHTML = '듣는 중… <b id="liveText"></b>';
      wrap.appendChild(p);
      el = $('#liveText');
    }
    if (el) el.textContent = text;
  }

  function typedSubmit() {
    var inp = $('#typed');
    if (!inp) return;
    var v = inp.value.trim();
    if (!v) { toast('영어로 입력해 주세요.'); return; }
    submitAnswer([v]);
  }

  function doMic() {
    if (!cur || cur.listening) return;
    if (cur.phase !== 'ask') return;
    if (webAsrMissing()) {
      cur.typed = true;
      cur.error = srErrorText({ code: 'unavailable' });
      render();
      return;
    }
    TTS.stop();
    cur.error = '';
    cur.typed = false;
    cur.listening = true;
    cur.live = '';
    render();
    SR.start(S.settings.accent, function (partial) {
      if (view !== 'study') return;
      cur.live = partial;
      showLive(partial);
    }).then(function (matches) {
      if (view !== 'study') return;
      submitAnswer(matches);
    }).catch(function (err) {
      if (view !== 'study') return;
      cur.listening = false;
      cur.live = '';
      cur.error = srErrorText(err);
      if (err && err.code === 'permission' && err.canAsk === false) sheetPermission();
      if (webBlocked(err && err.code)) cur.typed = true;
      render();
    });
  }

  function doRpMic() {
    if (!rp || rp.listening || rp.phase === 'answered') return;
    if (webAsrMissing()) {
      rp.error = srErrorText({ code: 'unavailable' });
      render();
      var ri0 = $('#rpText');
      if (ri0) ri0.focus();
      return;
    }
    TTS.stop();
    rp.error = '';
    rp.listening = true;
    rp.live = '';
    render();
    SR.start(S.settings.accent, function (partial) {
      if (view !== 'rp') return;
      rp.live = partial;
      var i = $('#rpText');
      if (i && !i.value) i.placeholder = partial;
    }).then(function (matches) {
      if (view !== 'rp') return;
      rpSubmit(matches);
    }).catch(function (err) {
      if (view !== 'rp') return;
      rp.listening = false;
      rp.live = '';
      rp.error = srErrorText(err);
      if (err && err.code === 'permission' && err.canAsk === false) sheetPermission();
      render();
      if (webBlocked(err && err.code)) {
        var ri1 = $('#rpText');
        if (ri1) ri1.focus();
      }
    });
  }

  function doShMic() {
    if (!sh || sh.listening) return;
    if (webAsrMissing()) {
      sh.error = srErrorText({ code: 'unavailable' });
      render();
      return;
    }
    TTS.stop();
    sh.error = '';
    sh.listening = true;
    sh.live = '';
    render();
    var it = sh.list[sh.i];
    SR.start(S.settings.accent, function (partial) {
      if (view !== 'shadow') return;
      sh.live = partial;
      showLive(partial);
    }).then(function (matches) {
      if (view !== 'shadow') return;
      var r = judgeSentence(it, matches);
      sh.listening = false;
      sh.live = '';
      if (!r) { sh.error = '잘 못 들었어요. 다시 시도해 주세요.'; render(); return; }
      sh.res = r;
      sh.phase = 'done';
      addXp(r.ok ? 5 : 2);
      save();
      render();
    }).catch(function (err) {
      if (view !== 'shadow') return;
      sh.listening = false;
      sh.live = '';
      sh.error = srErrorText(err);
      if (err && err.code === 'permission' && err.canAsk === false) sheetPermission();
      render();
    });
  }

  function saveCustom() {
    var en = ($('#cEn') || {}).value || '';
    var ko = ($('#cKo') || {}).value || '';
    var memo = ($('#cMemo') || {}).value || '';
    en = en.trim(); ko = ko.trim();
    if (!en || !ko) { toast('영어 문장과 한국어 뜻을 모두 입력해 주세요.'); return; }
    if (!/[a-zA-Z]/.test(en)) { toast('영어로 된 문장을 입력해 주세요.'); return; }
    var words = en.replace(/[^A-Za-z' ]/g, '').split(/\s+/).filter(Boolean);
    var blank = words.slice().sort(function (a, b) { return b.length - a.length; })[0] || en;
    var item = {
      id: 'c' + Date.now(), lv: S.settings.level || 5, scene: '나만의 문장',
      ko: ko, en: en, blank: blank,
      nuance: memo ? memo : '내가 직접 추가한 문장이에요. 실제 대화에서 써 보고 다시 복습해 보세요.',
      alt: '', tip: '내 문장은 실제로 말해 보며 속도를 익혀 보세요.', custom: true
    };
    S.custom.push(item);
    save();
    closeSheet();
    toast('문장을 추가했어요. 학습에 함께 나옵니다.');
    render();
  }

  function setLevel(n) {
    S.settings.level = n;
    save();
    if (view === 'welcome') { render(); return; }
    render();
    toast(n === 0 ? '전체 레벨로 학습해요.' : 'Lv.' + n + ' ' + LVNAME[n] + ' 문장으로 학습해요.');
  }

  document.addEventListener('click', function (ev) {
    var el = ev.target;
    while (el && el !== document && !(el.getAttribute && el.getAttribute('data-act'))) el = el.parentNode;
    if (!el || el === document || !el.getAttribute) return;
    var act = el.getAttribute('data-act');
    var v = el.getAttribute('data-v');
    switch (act) {
      case 'tab':
        var tb = el.getAttribute('data-tab');
        if (tb) { view = tb; render(); var V = $('#view'); if (V) V.scrollTop = 0; }
        break;
      case 'back': goBack(); break;
      case 'home': view = 'home'; render(); break;
      case 'level': setLevel(parseInt(v, 10)); break;
      case 'level-start': setLevel(parseInt(v, 10)); startSession(); break;
      case 'start':
        if (todayCount() >= S.settings.daily) startSession(weakItems().slice(0, 10));
        else startSession();
        break;
      case 'weak':
        var w = weakItems().slice(0, 12);
        if (!w.length) { toast('약점 표현이 아직 없어요. 먼저 학습해 보세요.'); break; }
        startSession(w);
        break;
      case 'shadow': startShadow(); break;
      case 'test-intro': startTest(); break;
      case 'welcome-test': startTest(); break;
      case 'welcome-pick': wstep = 1; render(); break;
      case 'welcome-level': setLevel(parseInt(v, 10)); break;
      case 'welcome-start':
        if (!S.settings.level) S.settings.level = 1;
        S.onboarded = true; save(); view = 'home'; render();
        break;
      case 'test-pick':
        if (tst && tst.picked < 0) { tst.picked = parseInt(v, 10); render(); }
        break;
      case 'test-next':
        if (!tst) break;
        tst.answers.push(tst.picked);
        tst.i += 1;
        tst.picked = -1;
        if (tst.i >= (TEST.questions || []).length) tst.done = true;
        render();
        break;
      case 'test-apply':
        S.settings.level = parseInt(v, 10);
        S.onboarded = true;
        save();
        view = 'home'; render();
        toast('Lv.' + S.settings.level + ' ' + LVNAME[S.settings.level] + '부터 시작해요.');
        break;
      case 'test-retry': startTest(); break;
      case 'mic': doMic(); break;
      case 'rp-mic': doRpMic(); break;
      case 'sh-mic': doShMic(); break;
      case 'type-toggle': cur.typed = !cur.typed; render(); break;
      case 'submit-typed': typedSubmit(); break;
      case 'hint':
        cur.hint = true;
        render();
        toast('첫 글자 힌트를 열었어요.');
        break;
      case 'reveal':
        cur.revealed = true;
        var it = sess && sess.q[sess.i];
        if (it) {
          cur.res = { heard: '', ok: false, almost: false, score: 0, full: compareText(it.en, '') };
          cur.phase = 'done';
          sm2(it.id, 1);
          addXp(1);
          save();
          render();
          TTS.speak(it.en);
        }
        break;
      case 'next': nextCard(); break;
      case 'quit':
        if (cur && cur.listening) SR.cancel();
        view = 'home'; render();
        break;
      case 'speak':
        if (sess) speakItem();
        else if (rp) speakNpc();
        break;
      case 'speak-slow': if (sess) speakItem(0.8 * (S.settings.rate || 1)); break;
      case 'accent-gb': S.settings.accent = 'en-GB'; save(); TTS.speak(sess ? sess.q[sess.i].en : ''); render(); break;
      case 'accent-au': S.settings.accent = 'en-AU'; save(); TTS.speak(sess ? sess.q[sess.i].en : ''); render(); break;
      case 'accent':
        S.settings.accent = v; save(); render();
        toast(v === 'en-US' ? '미국식 발음' : (v === 'en-GB' ? '영국식 발음' : '호주식 발음'));
        break;
      case 'rp-open': rpOpen(v); break;
      case 'rp-exit': if (rp && rp.listening) SR.cancel(); view = 'roleplay'; render(); break;
      case 'rp-speak': speakNpc(); break;
      case 'rp-slow': if (rp) TTS.speak(rp.sc.turns[rp.i].npc, 0.8 * (S.settings.rate || 1)); break;
      case 'rp-send':
        var ri = $('#rpText');
        if (ri && ri.value.trim()) rpSubmit([ri.value.trim()]);
        else toast('영어로 응답을 입력해 주세요.');
        break;
      case 'rp-show':
        if (rp) {
          rp.heard = rp.sc.turns[rp.i].model;
          rp.res = { heard: rp.sc.turns[rp.i].model, ok: false, almost: false, score: 0 };
          rp.phase = 'answered';
          rp.turns[rp.i] = rp.res;
          render();
        }
        break;
      case 'rp-next':
        if (!rp) break;
        rp.i += 1;
        rp.phase = 'npc';
        rp.res = null;
        rp.heard = '';
        rp.tries = 0;
        if (rp.i >= rp.sc.turns.length) rp.done = true;
        render();
        if (!rp.done) speakNpc();
        break;
      case 'rp-again': rpOpen(rp.sc.id); break;
      case 'sh-play': if (sh) TTS.speak(sh.list[sh.i].en, parseFloat(v)); break;
      case 'sh-next':
        if (!sh) break;
        sh.i += 1;
        if (sh.i >= sh.list.length) { view = 'home'; render(); toast('섀도잉을 마쳤어요. 발음이 한결 좋아졌어요!'); break; }
        sh.phase = 'ask'; sh.heard = ''; sh.res = null; sh.live = ''; sh.error = '';
        render();
        TTS.speak(sh.list[sh.i].en);
        break;
      case 'goal': S.settings.daily = parseInt(v, 10); save(); render(); break;
      case 'rate': S.settings.rate = parseFloat(v); save(); render(); break;
      case 'auto': S.settings.auto = !S.settings.auto; save(); render(); break;
      case 'dark':
        S.settings.dark = !S.settings.dark;
        document.documentElement.classList.toggle('dark', S.settings.dark);
        save(); render();
        break;
      case 'tts-test':
        TTS.speak('Hello! Let\'s speak English together.', S.settings.rate);
        toast('발음을 재생해요. 소리가 안 들리면 기기 TTS 설정을 확인해 주세요.');
        break;
      case 'mic-test':
        if (view === 'settings') {
          SR.start(S.settings.accent).then(function (m) {
            toast('잘 들려요: ' + (m[0] || '').slice(0, 40));
          }).catch(function (e) { toast(srErrorText(e)); });
        }
        break;
      case 'custom-open': sheetCustom(); break;
      case 'custom-save': saveCustom(); break;
      case 'custom-del':
        S.custom = S.custom.filter(function (x) { return x.id !== v; });
        save(); render(); toast('문장을 삭제했어요.');
        break;
      case 'guide': sheetGuide(); break;
      case 'sheet-close': closeSheet(); break;
      case 'perm-retry':
        closeSheet();
        if (view === 'study') doMic(); else if (view === 'rp') doRpMic(); else if (view === 'shadow') doShMic();
        break;
      case 'open-settings':
        if (window.AndroidSpeech && typeof window.AndroidSpeech.openSettings === 'function') {
          window.AndroidSpeech.openSettings();
        } else toast('설정 → 앱 → 말문 영어 → 권한에서 마이크를 허용해 주세요.');
        break;
      case 'reset':
        openSheet('<div class="grab"></div><h2>학습 기록 초기화</h2>' +
          '<p class="sub">카드 기록, 연속 학습일, 나만의 문장이 모두 지워져요. 되돌릴 수 없어요.</p>' +
          '<div class="btn-row" style="margin-top:10px"><button class="btn ghost" data-act="sheet-close">취소</button>' +
          '<button class="btn" style="background:var(--no)" data-act="reset-yes">모두 지우기</button></div>');
        break;
      case 'reset-yes':
        clearAll();
        S = load();
        document.documentElement.classList.toggle('dark', S.settings.dark);
        closeSheet();
        wstep = 0;
        view = 'welcome';
        render();
        toast('학습 기록을 초기화했어요.');
        break;
      default: break;
    }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && view === 'rp') {
      var ri = $('#rpText');
      if (ri && document.activeElement === ri) { e.preventDefault(); if (ri.value.trim()) rpSubmit([ri.value.trim()]); }
    }
  });

  document.addEventListener('input', function (e) {
    if (e.target && e.target.id === 'rpText') {
      var btn = $('[data-act="rp-send"]');
      if (btn) btn.style.opacity = e.target.value.trim() ? '1' : '.5';
    }
  });

  function goBack() {
    if (sheetOpen) { closeSheet(); return; }
    if (view === 'study') {
      if (cur && cur.listening) SR.cancel();
      view = 'home'; render(); return;
    }
    if (view === 'rp') { if (rp && rp.listening) SR.cancel(); view = 'roleplay'; render(); return; }
    if (view === 'shadow') { view = 'home'; render(); return; }
    if (view === 'done' || view === 'test') { view = S.onboarded ? 'home' : 'welcome'; render(); return; }
    if (view === 'welcome') return;
    if (!TABS[view]) { view = 'home'; render(); return; }
    if (view !== 'home') { view = 'home'; render(); return; }
  }

  window.__appBack = function () {
    if (sheetOpen) { closeSheet(); return true; }
    if (view === 'home') return false;
    if (view === 'welcome') return true;
    goBack();
    return true;
  };

  window.__state = function () { return S; };
  window.__studyItem = function () { return (sess && sess.q[sess.i]) || null; };
  window.__shadowItem = function () { return (sh && sh.list[sh.i]) || null; };
  window.__view = function () { return view; };
  window.__judge = function (en, blank, cands) {
    var r = judgeSentence({ en: en, blank: blank, ko: '', scene: '' }, cands || []);
    if (!r) return null;
    var missing = [];
    r.full.words.forEach(function (w, i) { if (!r.full.hit[i]) missing.push(w); });
    return {
      ok: r.ok, almost: r.almost, score: r.score, key: r.key,
      heard: r.heard, missing: missing, extra: r.full.extra
    };
  };

  /* ------------------------------------------------------------------ boot */
  function boot() {
    if (S.settings.dark) document.documentElement.classList.add('dark');
    if (WEB && WEB.tts) { WEB.tts.setAccent(S.settings.accent); WEB.tts.setRate(S.settings.rate); }
    TTS.init();
    view = S.onboarded ? 'home' : 'welcome';
    render();
  }
  boot();
})();

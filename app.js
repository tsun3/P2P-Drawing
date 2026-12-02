import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.0/+esm';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

// ============================================================
// 基本設定
// ============================================================
const COLORS = ['#1c1c1e', '#ffffff', '#ff3b5c', '#ff8fb1', '#2f7bff', '#34c759'];
const SIZES = [0.008, 0.014, 0.026];      // 線の太さ（画面の幅に対する割合）
const SIZE_DOTS = [6, 10, 16];            // ツールバーに出す丸の大きさ(px)
const SEND_INTERVAL_MS = 40;              // 描いている途中の線を送る間隔
const PING_MS = 4000;                     // 「見てるよ」を送る間隔
const OFFLINE_AFTER_MS = 10000;           // これだけ「見てるよ」が来なければオフライン扱い

const $ = (id) => document.getElementById(id);
const SCREENS = ['loading', 'config', 'pair', 'main'];
const show = (name) => SCREENS.forEach((s) => $('screen-' + s).classList.toggle('hidden', s !== name));

const isStandalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 保存できなくても動く */ } },
};

// ============================================================
// 状態
// ============================================================
let sb;                 // Supabase クライアント
let me;                 // 自分のユーザーID
let pairId = null;
let pairCode = null;
let partnerId = null;
let channel = null;     // リアルタイム通信のチャンネル
let channelReady = null;

const tool = { color: COLORS[0], size: 1, erase: false };
let strokes = [];               // 確定した線（古い順）
const live = new Map();         // 相手が描いている途中の線
let current = null;             // 自分が描いている途中の線
let activePointer = null;
let pending = [];               // まだ送っていない点
let sendTimer = null;
let waitTimer = null;
let drawingTimer = null;
let partnerOnline = false;
let partnerLastSeen = 0;
let pingTimer = null;
let partnerDrawing = false;
let bgPath = null;

// ============================================================
// キャンバス（描画）
// 座標は「画面の幅 = 1」として保存するので、機種が違っても形が崩れない
// ============================================================
const canvas = $('canvas');
const ctx = canvas.getContext('2d');
let W = 1;

function resize() {
  const dpr = window.devicePixelRatio || 1;
  W = canvas.clientWidth || 1;
  const H = canvas.clientHeight || 1;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  redraw();
}

function applyStyle(s) {
  ctx.globalCompositeOperation = s.erase ? 'destination-out' : 'source-over';
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineWidth = s.width * W;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
}

// s.points の from 番目以降を描く（from=0 なら最初から）
function drawStroke(s, from = 0) {
  const p = s.points;
  if (!p.length) return;
  applyStyle(s);
  if (p.length === 1) {
    ctx.beginPath();
    ctx.arc(p[0][0] * W, p[0][1] * W, (s.width * W) / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  const start = Math.max(0, from - 1);
  ctx.beginPath();
  ctx.moveTo(p[start][0] * W, p[start][1] * W);
  for (let i = start + 1; i < p.length; i++) ctx.lineTo(p[i][0] * W, p[i][1] * W);
  ctx.stroke();
}

function redraw() {
  ctx.globalCompositeOperation = 'source-over';
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  for (const s of strokes) drawStroke(s);
  for (const s of live.values()) drawStroke(s);
  if (current) drawStroke(current);
}

const round4 = (v) => Math.round(v * 10000) / 10000;
function toPoint(e) {
  const r = canvas.getBoundingClientRect();
  return [round4((e.clientX - r.left) / W), round4((e.clientY - r.top) / W)];
}

canvas.addEventListener('pointerdown', (e) => {
  if (current || !pairId) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  e.preventDefault();
  canvas.setPointerCapture(e.pointerId);
  activePointer = e.pointerId;
  current = {
    id: crypto.randomUUID(),
    user_id: me,
    color: tool.color,
    width: SIZES[tool.size],
    erase: tool.erase,
    points: [toPoint(e)],
  };
  drawStroke(current);
  send('start', { id: current.id, color: current.color, width: current.width, erase: current.erase, p: current.points[0] });
  clearInterval(sendTimer);
  sendTimer = setInterval(flush, SEND_INTERVAL_MS);
});

canvas.addEventListener('pointermove', (e) => {
  if (!current || e.pointerId !== activePointer) return;
  e.preventDefault();
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  const from = current.points.length;
  const minDist = 0.6 / W; // 0.6px より近い点は省く
  for (const ev of events.length ? events : [e]) {
    const pt = toPoint(ev);
    const last = current.points[current.points.length - 1];
    if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) < minDist) continue;
    current.points.push(pt);
    pending.push(pt);
  }
  if (current.points.length > from) drawStroke(current, from);
});

canvas.addEventListener('pointerup', finishStroke);
canvas.addEventListener('pointercancel', finishStroke);

function flush() {
  if (!current || !pending.length) return;
  send('move', { id: current.id, pts: pending });
  pending = [];
}

async function finishStroke(e) {
  if (!current || (e && e.pointerId !== activePointer)) return;
  flush();
  clearInterval(sendTimer);
  const s = current;
  current = null;
  activePointer = null;
  strokes.push(s);
  send('end', { stroke: s });
  const { error } = await sb.from('strokes').insert({
    id: s.id, pair_id: pairId, color: s.color, width: s.width, erase: s.erase, points: s.points,
  });
  if (error) toast('保存に失敗しました：' + error.message);
}

// ============================================================
// リアルタイム通信
// ============================================================
function send(event, payload = {}) {
  if (!channel) return;
  channel.send({ type: 'broadcast', event, payload }).catch(() => {});
}

const HANDLERS = {
  start({ id, color, width, erase, p }) {
    const s = { id, user_id: partnerId, color, width, erase, points: [p] };
    live.set(id, s);
    drawStroke(s);
    setPartnerDrawing();
  },
  move({ id, pts }) {
    const s = live.get(id);
    if (!s) return; // 最初を受け取り損ねた線は end で受け取る
    const from = s.points.length;
    s.points.push(...pts);
    drawStroke(s, from);
    setPartnerDrawing();
  },
  end({ stroke }) {
    const l = live.get(stroke.id);
    live.delete(stroke.id);
    if (!strokes.some((x) => x.id === stroke.id)) strokes.push(stroke);
    if (!l || l.points.length !== stroke.points.length) redraw();
  },
  delete({ id }) {
    strokes = strokes.filter((s) => s.id !== id);
    redraw();
  },
  clear() {
    strokes = [];
    live.clear();
    redraw();
    toast('相手が全部消しました');
  },
  bg({ user_id }) {
    if (user_id === me) {
      loadBackground();
      toast('相手が背景を変えてくれたよ');
    }
  },
  // 相手が画面を見ている合図（ask=true なら「そっちはいる？」の問いかけ）
  ping({ ask }) {
    markPartnerSeen();
    if (ask && isVisible()) send('ping');
  },
  // 相手が画面を離れた合図
  away() {
    setPartnerOffline();
  },
  joined() {
    if (!partnerId) loadMembers();
  },
  left() {
    partnerId = null;
    toast('相手がペアを解除しました');
    showWaiting();
  },
};

function connect() {
  if (channel) sb.removeChannel(channel);
  channel = sb.channel('pair:' + pairId, {
    config: { private: true, broadcast: { self: false } },
  });
  for (const [event, fn] of Object.entries(HANDLERS)) {
    channel.on('broadcast', { event }, ({ payload }) => fn(payload || {}));
  }

  channelReady = new Promise((resolve) => {
    const timer = setTimeout(resolve, 8000);
    channel.subscribe(async (status, err) => {
      if (status === 'SUBSCRIBED') {
        clearTimeout(timer);
        startHeartbeat();   // つながるたびに（再接続も含む）「見てるよ」を開始
        resolve();
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        console.warn('realtime', status, err);
      }
    });
  });
  return sb.realtime.setAuth().then(() => channelReady);
}

// ---- オンライン表示 ----
// 画面を見ている間は数秒おきに「見てるよ(ping)」を送り、離れた瞬間に「離れたよ(away)」を送る。
// away を送れずに消えた場合（電波切れ等）も、ping が途切れて OFFLINE_AFTER_MS 後にオフラインになる。
const isVisible = () => document.visibilityState === 'visible';

function startHeartbeat() {
  clearInterval(pingTimer);
  pingTimer = null;
  if (!pairId || !isVisible()) return;
  send('ping', { ask: true });
  pingTimer = setInterval(() => send('ping'), PING_MS);
}

function stopHeartbeat() {
  clearInterval(pingTimer);
  pingTimer = null;
  send('away');
}

function markPartnerSeen() {
  partnerLastSeen = Date.now();
  if (!partnerOnline) { partnerOnline = true; renderStatus(); }
}

function setPartnerOffline() {
  partnerLastSeen = 0;
  partnerDrawing = false;
  if (partnerOnline) { partnerOnline = false; renderStatus(); }
}

function checkPartnerTimeout() {
  if (partnerOnline && Date.now() - partnerLastSeen > OFFLINE_AFTER_MS) setPartnerOffline();
}

function setPartnerDrawing() {
  markPartnerSeen();
  partnerDrawing = true;
  renderStatus();
  clearTimeout(drawingTimer);
  drawingTimer = setTimeout(() => { partnerDrawing = false; renderStatus(); }, 1500);
}

function renderStatus() {
  const el = $('status');
  el.classList.toggle('online', partnerOnline && !partnerDrawing);
  el.classList.toggle('drawing', partnerDrawing);
  $('status-text').textContent = partnerDrawing ? '相手が書いています…'
    : partnerOnline ? '相手がオンライン' : '相手はオフライン';
}

// ============================================================
// ペアリング
// ============================================================
async function loadPair() {
  const { data, error } = await sb.from('pair_members').select('pair_id').eq('user_id', me).maybeSingle();
  if (error) throw error;
  if (!data) {
    pairId = null;
    return showPairStart();
  }
  pairId = data.pair_id;
  const { data: pair } = await sb.from('pairs').select('code').eq('id', pairId).maybeSingle();
  pairCode = pair?.code ?? '';
  await connect();
  await loadMembers();
}

async function loadMembers() {
  const { data, error } = await sb.from('pair_members').select('user_id').eq('pair_id', pairId);
  if (error) return;
  partnerId = data.find((m) => m.user_id !== me)?.user_id ?? null;
  if (partnerId) enterMain();
  else showWaiting();
}

function showPairStart() {
  stopWaiting();
  show('pair');
  $('pair-start').classList.remove('hidden');
  $('pair-waiting').classList.add('hidden');
  $('install-hint').classList.toggle('hidden', !(isIOS && !isStandalone));
}

function showWaiting() {
  show('pair');
  $('pair-start').classList.add('hidden');
  $('pair-waiting').classList.remove('hidden');
  $('pair-code').textContent = pairCode;
  $('install-hint').classList.add('hidden');
  stopWaiting();
  waitTimer = setInterval(loadMembers, 4000);
}

function stopWaiting() {
  clearInterval(waitTimer);
  waitTimer = null;
}

function setPairError(err) {
  $('pair-error').textContent = err ? (err.message || String(err)) : '';
}

$('btn-create').addEventListener('click', async (e) => {
  e.target.disabled = true;
  setPairError(null);
  const { error } = await sb.rpc('create_pair');
  e.target.disabled = false;
  if (error) return setPairError(error);
  await loadPair();
});

$('form-join').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = $('input-code').value.trim().toUpperCase();
  if (code.length !== 6) return setPairError('6文字のコードを入れてください');
  setPairError(null);
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  const { error } = await sb.rpc('join_pair', { p_code: code });
  btn.disabled = false;
  if (error) return setPairError(error);
  await loadPair();
  send('joined');
});

$('btn-share').addEventListener('click', async () => {
  const text = `P2P Drawing で一緒に落書きしよう！\n招待コード：${pairCode}\n${location.origin}${location.pathname}`;
  try {
    if (navigator.share) await navigator.share({ text });
    else { await navigator.clipboard.writeText(text); toastPair('コピーしました'); }
  } catch { /* キャンセル */ }
});

$('btn-cancel-pair').addEventListener('click', leavePair);

function toastPair(msg) {
  $('pair-error').textContent = msg;
  setTimeout(() => { if ($('pair-error').textContent === msg) $('pair-error').textContent = ''; }, 2000);
}

async function leavePair() {
  clearInterval(pingTimer);
  send('left');
  await sb.rpc('leave_pair');
  if (channel) sb.removeChannel(channel);
  channel = null;
  pairId = partnerId = pairCode = null;
  strokes = [];
  live.clear();
  showPairStart();
}

// ============================================================
// メイン画面
// ============================================================
async function enterMain() {
  stopWaiting();
  const firstTime = $('screen-main').classList.contains('hidden');
  show('main');
  if (firstTime) resize();
  await Promise.all([loadStrokes(), loadBackground()]);
  renderStatus();
  send('ping', { ask: true });
}

async function loadStrokes() {
  const { data, error } = await sb.from('strokes')
    .select('id,user_id,color,width,erase,points')
    .eq('pair_id', pairId)
    .order('created_at', { ascending: true });
  if (error) return toast('読み込みに失敗しました');
  strokes = data;
  redraw();
}

async function loadBackground() {
  const { data } = await sb.from('screens').select('background_path')
    .eq('pair_id', pairId).eq('user_id', me).maybeSingle();
  const path = data?.background_path ?? null;
  if (path === bgPath) return;
  bgPath = path;
  if (!path) { $('bg').style.backgroundImage = ''; return; }
  const { data: signed, error } = await sb.storage.from('backgrounds').createSignedUrl(path, 60 * 60 * 24 * 7);
  if (error) return;
  const img = new Image();
  img.onload = () => { $('bg').style.backgroundImage = `url("${signed.signedUrl}")`; };
  img.src = signed.signedUrl;
}

// ---- 背景画像を変える ----
let bgTarget = null;

function pickBackground(target) {
  closeSheet();
  if (!target) return toast('まだ相手がいません');
  bgTarget = target;
  $('file-input').value = '';
  $('file-input').click();
}

$('file-input').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file || !bgTarget) return;
  const target = bgTarget;
  toast('アップロード中…', 0);
  try {
    const blob = await shrinkImage(file);
    const path = `${pairId}/${target}/${Date.now()}.jpg`;
    const up = await sb.storage.from('backgrounds').upload(path, blob, { contentType: 'image/jpeg' });
    if (up.error) throw up.error;

    const { data: old } = await sb.from('screens').select('background_path')
      .eq('pair_id', pairId).eq('user_id', target).maybeSingle();
    const { error } = await sb.from('screens').upsert({
      pair_id: pairId, user_id: target, background_path: path,
      updated_by: me, updated_at: new Date().toISOString(),
    });
    if (error) throw error;
    if (old?.background_path) sb.storage.from('backgrounds').remove([old.background_path]);

    send('bg', { user_id: target });
    if (target === me) await loadBackground();
    toast(target === me ? '自分の背景を変えました' : '相手の背景を変えました');
  } catch (err) {
    toast('失敗しました：' + (err.message || err));
  }
});

// 長い辺を 1600px までに縮めて JPEG にする（容量の節約）
function shrinkImage(file, max = 1600) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * scale);
      c.height = Math.round(img.naturalHeight * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error('画像を変換できませんでした'))), 'image/jpeg', 0.85);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像を読み込めませんでした')); };
    img.src = url;
  });
}

// ---- ツールバー ----
function buildToolbar() {
  const box = $('colors');
  for (const c of COLORS) {
    const b = document.createElement('button');
    b.className = 'swatch';
    b.style.background = c;
    b.dataset.color = c;
    b.setAttribute('aria-label', '色 ' + c);
    b.addEventListener('click', () => { tool.color = c; tool.erase = false; renderToolbar(); });
    box.appendChild(b);
  }
  $('tool-size').addEventListener('click', () => { tool.size = (tool.size + 1) % SIZES.length; renderToolbar(); });
  $('tool-eraser').addEventListener('click', () => { tool.erase = !tool.erase; renderToolbar(); });
  $('tool-undo').addEventListener('click', undo);
  $('tool-clear').addEventListener('click', clearAll);
  $('tool-menu').addEventListener('click', openSheet);
  renderToolbar();
}

function renderToolbar() {
  for (const b of $('colors').children) b.classList.toggle('active', !tool.erase && b.dataset.color === tool.color);
  $('tool-eraser').classList.toggle('active', tool.erase);
  const d = SIZE_DOTS[tool.size];
  Object.assign($('size-dot').style, { width: d + 'px', height: d + 'px' });
}

async function undo() {
  for (let i = strokes.length - 1; i >= 0; i--) {
    if (strokes[i].user_id === me) {
      const [s] = strokes.splice(i, 1);
      redraw();
      send('delete', { id: s.id });
      await sb.from('strokes').delete().eq('id', s.id);
      return;
    }
  }
}

async function clearAll() {
  if (!await askConfirm('全部消しますか？', '相手の画面からも消えます', '消す', true)) return;
  strokes = [];
  live.clear();
  redraw();
  send('clear');
  const { error } = await sb.from('strokes').delete().eq('pair_id', pairId);
  if (error) toast('消去に失敗しました');
}

// ---- メニュー ----
function openSheet() {
  $('menu-clock-state').textContent = store.get('clock', true) ? 'オン' : 'オフ';
  $('sheet').classList.remove('hidden');
  $('sheet-backdrop').classList.remove('hidden');
}
function closeSheet() {
  $('sheet').classList.add('hidden');
  $('sheet-backdrop').classList.add('hidden');
}
$('sheet-backdrop').addEventListener('click', closeSheet);
$('menu-close').addEventListener('click', closeSheet);
$('menu-bg-partner').addEventListener('click', () => pickBackground(partnerId));
$('menu-bg-mine').addEventListener('click', () => pickBackground(me));
$('menu-clock').addEventListener('click', () => {
  store.set('clock', !store.get('clock', true));
  applyClock();
  closeSheet();
});
$('menu-leave').addEventListener('click', async () => {
  closeSheet();
  if (await askConfirm('ペアを解除しますか？', 'もう一度つなぐには新しいコードが必要です', '解除する', true)) await leavePair();
});

// ---- 時計（ロック画面風） ----
const WEEK = ['日', '月', '火', '水', '木', '金', '土'];
function tickClock() {
  const d = new Date();
  $('clock-date').textContent = `${d.getMonth() + 1}月${d.getDate()}日 ${WEEK[d.getDay()]}曜日`;
  $('clock-time').textContent = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function applyClock() {
  $('clock').classList.toggle('hidden', !store.get('clock', true));
}

// ---- 確認ダイアログ（ガラス） ----
function askConfirm(title, text, okLabel = 'OK', danger = false) {
  return new Promise((resolve) => {
    const box = $('confirm');
    $('confirm-title').textContent = title;
    $('confirm-text').textContent = text;
    $('confirm-ok').textContent = okLabel;
    $('confirm-ok').classList.toggle('danger', danger);
    box.classList.remove('hidden');
    const done = (v) => {
      box.classList.add('hidden');
      $('confirm-ok').onclick = $('confirm-cancel').onclick = box.querySelector('.backdrop').onclick = null;
      resolve(v);
    };
    $('confirm-ok').onclick = () => done(true);
    $('confirm-cancel').onclick = () => done(false);
    box.querySelector('.backdrop').onclick = () => done(false);
  });
}

// ---- お知らせ表示 ----
let toastTimer = null;
function toast(msg, ms = 2500) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

// ============================================================
// 新しい版が公開されていたら自動で読み込み直す
// ============================================================
const WATCH_FILES = ['./', 'app.js', 'style.css', 'config.js'];
let bootFingerprint = null;

async function fingerprint() {
  try {
    const texts = await Promise.all(WATCH_FILES.map((u) =>
      fetch(u, { cache: 'no-cache' }).then((r) => (r.ok ? r.text() : ''))));
    return texts.join('\u0000');
  } catch {
    return null; // 電波が無いときは確認しない
  }
}

async function reloadIfUpdated() {
  if (!bootFingerprint || current) return false;
  const now = await fingerprint();
  if (now && now !== bootFingerprint) {
    location.reload();
    return true;
  }
  return false;
}

// ============================================================
// 起動
// ============================================================
async function main() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
  }
  fingerprint().then((f) => { bootFingerprint = f; });

  if (!SUPABASE_URL.startsWith('https://') || SUPABASE_KEY.startsWith('YOUR_')) {
    show('config');
    return;
  }
  sb = createClient(SUPABASE_URL, SUPABASE_KEY);

  let { data: { session } } = await sb.auth.getSession();
  if (!session) {
    const { data, error } = await sb.auth.signInAnonymously();
    if (error) throw error;
    session = data.session;
  }
  me = session.user.id;

  buildToolbar();
  tickClock();
  applyClock();
  setInterval(tickClock, 10000);
  setInterval(checkPartnerTimeout, 1000);
  // ページが閉じられる時も「離れたよ」
  window.addEventListener('pagehide', () => { if (pairId) send('away'); });
  window.addEventListener('resize', resize);

  // アプリに戻ってきたら、見逃した分を読み直す
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'hidden') {
      if (current) finishStroke();
      stopHeartbeat();
      setPartnerOffline(); // 戻ってきた時に古い表示が残らないように一旦リセット
      return;
    }
    if (await reloadIfUpdated()) return;
    tickClock();
    if (!pairId) return;
    if (!channel || channel.state !== 'joined') await connect();
    else startHeartbeat();
    if (partnerId) { await loadStrokes(); await loadBackground(); }
    else await loadMembers();
  });

  await loadPair();
}

// iOS のピンチ拡大を防ぐ
document.addEventListener('gesturestart', (e) => e.preventDefault());

main().catch((err) => {
  console.error(err);
  show('pair');
  $('pair-start').classList.add('hidden');
  $('pair-waiting').classList.add('hidden');
  setPairError('エラー：' + (err.message || err));
});

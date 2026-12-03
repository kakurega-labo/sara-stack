// 食べたら積め！ の中継役（Cloudflare Pages の _worker.js）
// ・/api/ 以外は、そのままゲームのファイル（index.html など）を返す
// ・ランキングは D1（変数名 DB）に保存する。表は最初の呼び出しで自動で作る
//
// API
//   GET  /api/rank?mode=oaiso|tabe&period=week|all&dev=…&cm=…
//        → { top:[{rank,name,cm}], count, me:{rank,name,cm}|null, would:順位|null }
//        cm を渡すと「その記録を登録したら何位か（would）」も返す
//   POST /api/rank  { mode, dev, name, cm }  → { ok:true, week:{rank,cm}, all:{rank,cm} }
//   POST /api/name  { dev, name }            → { ok:true }（その端末の記録の名前を全部変える）
//
// dev：遊ぶ人の端末ごとの番号（ゲームが localStorage に作る）。同じ端末の記録は、いちばん高いものだけが順位に出る。

const MODES = ['oaiso', 'tabe'];
const TOP = 10;              // 一覧に出す人数
const MAX_CM = 300;          // これより高い記録は受け付けない
const POSTS_PER_DAY = 60;    // 1回線あたり、1日に登録できる回数
const NAME_MAX = 8;
// 名前に使えない言葉（ひらがな・カタカナ・英字を小文字にしてから、ふくまれていたら断る）。足すときはここに。
const NG = ['しね', '死ね', 'ころす', '殺す', 'ちんこ', 'ちんぽ', 'まんこ', 'セックス', 'せっくす', 'うんこ', 'fuck', 'shit', 'sex', 'porn', 'nigger', 'nigga', 'kill', 'rape'];

let ready = false;
async function setup(db) {
  if (ready) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS scores (id INTEGER PRIMARY KEY AUTOINCREMENT, mode TEXT NOT NULL, dev TEXT NOT NULL, name TEXT NOT NULL, cm REAL NOT NULL, ts INTEGER NOT NULL)'),
    db.prepare('CREATE INDEX IF NOT EXISTS scores_mode_ts ON scores (mode, ts)'),
    db.prepare('CREATE INDEX IF NOT EXISTS scores_dev ON scores (dev)'),
    db.prepare('CREATE TABLE IF NOT EXISTS hits (ip TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (ip, day))'),
  ]);
  ready = true;
}

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

// 今週の始まり（日本時間の月曜 0:00）。ミリ秒
function weekStart(now = Date.now()) {
  const jst = new Date(now + 9 * 3600e3);
  const dow = (jst.getUTCDay() + 6) % 7; // 月曜=0
  const d = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate()) - dow * 864e5;
  return d - 9 * 3600e3;
}
const dayKey = (now = Date.now()) => new Date(now + 9 * 3600e3).toISOString().slice(0, 10);

function cleanName(s) {
  if (typeof s !== 'string') return null;
  s = s.normalize('NFKC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  const chars = [...s];
  if (!chars.length || chars.length > NAME_MAX) return null;
  const low = s.toLowerCase().replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60)).replace(/\s/g, '');
  if (NG.some(w => low.includes(w.toLowerCase().replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60))))) return null;
  return s;
}
const okDev = d => typeof d === 'string' && /^[a-z0-9]{16,40}$/.test(d);
const okMode = m => MODES.includes(m);

// 端末ごとのいちばん高い記録を並べたときの、上位と人数
async function board(db, mode, since) {
  const top = await db.prepare(
    'SELECT dev, name, MAX(cm) AS cm FROM scores WHERE mode = ?1 AND ts >= ?2 GROUP BY dev ORDER BY cm DESC, MIN(ts) ASC LIMIT ?3'
  ).bind(mode, since, TOP).all();
  const cnt = await db.prepare('SELECT COUNT(DISTINCT dev) AS n FROM scores WHERE mode = ?1 AND ts >= ?2').bind(mode, since).first();
  return { top: top.results || [], count: cnt ? cnt.n : 0 };
}
async function bestOf(db, mode, since, dev) {
  const r = await db.prepare('SELECT name, MAX(cm) AS cm FROM scores WHERE mode = ?1 AND ts >= ?2 AND dev = ?3').bind(mode, since, dev).first();
  return r && r.cm != null ? r : null;
}
// cm より高い記録を持つ、ほかの端末の数＋1
async function rankFor(db, mode, since, cm, dev) {
  const r = await db.prepare(
    'SELECT COUNT(*) AS n FROM (SELECT dev, MAX(cm) AS m FROM scores WHERE mode = ?1 AND ts >= ?2 GROUP BY dev) WHERE m > ?3 AND dev != ?4'
  ).bind(mode, since, cm, dev || '').first();
  return (r ? r.n : 0) + 1;
}

async function getRank(db, url) {
  const mode = url.searchParams.get('mode'), period = url.searchParams.get('period') || 'week';
  if (!okMode(mode)) return json({ error: 'badmode' }, 400);
  const since = period === 'all' ? 0 : weekStart();
  const dev = url.searchParams.get('dev');
  const { top, count } = await board(db, mode, since);
  let me = null, would = null;
  const mine = okDev(dev) ? await bestOf(db, mode, since, dev) : null;
  if (mine) me = { name: mine.name, cm: mine.cm, rank: await rankFor(db, mode, since, mine.cm, dev) };
  const cmq = parseFloat(url.searchParams.get('cm'));
  if (isFinite(cmq) && cmq > 0) {
    const c = Math.max(cmq, mine ? mine.cm : 0);
    would = await rankFor(db, mode, since, c, okDev(dev) ? dev : '');
  }
  return json({
    top: top.map((r, i) => ({ rank: i + 1, name: r.name, cm: r.cm, me: okDev(dev) && r.dev === dev })),
    count, me, would,
  });
}

async function limit(db, req) {
  const ip = req.headers.get('cf-connecting-ip') || 'unknown', day = dayKey();
  const r = await db.prepare('INSERT INTO hits (ip, day, n) VALUES (?1, ?2, 1) ON CONFLICT(ip, day) DO UPDATE SET n = n + 1 RETURNING n').bind(ip, day).first();
  if (Math.random() < 0.02) await db.prepare('DELETE FROM hits WHERE day < ?1').bind(dayKey(Date.now() - 3 * 864e5)).run();
  return r && r.n > POSTS_PER_DAY;
}

async function postRank(db, req) {
  let b; try { b = await req.json(); } catch { return json({ error: 'badjson' }, 400); }
  if (!okMode(b.mode)) return json({ error: 'badmode' }, 400);
  if (!okDev(b.dev)) return json({ error: 'baddev' }, 400);
  const name = cleanName(b.name); if (!name) return json({ error: 'badname' }, 400);
  const cm = Math.round(Number(b.cm) * 10) / 10;
  if (!isFinite(cm) || cm <= 0 || cm > MAX_CM) return json({ error: 'badcm' }, 400);
  if (await limit(db, req)) return json({ error: 'toomany' }, 429);
  const now = Date.now();
  await db.batch([
    db.prepare('INSERT INTO scores (mode, dev, name, cm, ts) VALUES (?1, ?2, ?3, ?4, ?5)').bind(b.mode, b.dev, name, cm, now),
    db.prepare('UPDATE scores SET name = ?1 WHERE dev = ?2').bind(name, b.dev),
  ]);
  const ws = weekStart(now), out = {};
  for (const [k, since] of [['week', ws], ['all', 0]]) {
    const mine = await bestOf(db, b.mode, since, b.dev);
    out[k] = { cm: mine.cm, rank: await rankFor(db, b.mode, since, mine.cm, b.dev) };
  }
  return json({ ok: true, name, ...out });
}

async function postName(db, req) {
  let b; try { b = await req.json(); } catch { return json({ error: 'badjson' }, 400); }
  if (!okDev(b.dev)) return json({ error: 'baddev' }, 400);
  const name = cleanName(b.name); if (!name) return json({ error: 'badname' }, 400);
  if (await limit(db, req)) return json({ error: 'toomany' }, 429);
  await db.prepare('UPDATE scores SET name = ?1 WHERE dev = ?2').bind(name, b.dev).run();
  return json({ ok: true, name });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    if (!env.DB) return json({ error: 'nodb' }, 500);
    try {
      await setup(env.DB);
      if (url.pathname === '/api/rank' && req.method === 'GET') return await getRank(env.DB, url);
      if (url.pathname === '/api/rank' && req.method === 'POST') return await postRank(env.DB, req);
      if (url.pathname === '/api/name' && req.method === 'POST') return await postName(env.DB, req);
      return json({ error: 'notfound' }, 404);
    } catch (e) {
      return json({ error: 'server' }, 500);
    }
  },
};

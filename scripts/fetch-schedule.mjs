// 公式 TDR 日別カレンダーから 1 か月分のショー ・ パレード時刻を取得する (§0.8 / SPEC §3.10)。
//
// 使い方:
//   npm run fetch-schedule -- 2026-07
//   → src/data/schedule/2026-07.json を生成。
//
// 規約遵守 (SPEC §18.1):
//   - User-Agent を明示 (連絡先 URL 入り)
//   - リクエスト間 3 秒 sleep (サーバー負荷を抑制)
//   - 1 か月分を 1 回だけ取得する想定 (高頻度アクセスしない)
//   - robots.txt は WAF で機械取得できないため、公式の利用規約を別途確認のうえ自己責任で実行すること
//   - 公式ページは SPA でクライアントレンダリングのため Playwright (headless Chrome) で DOM 確定後にパース
//
// 注意: 公式 DOM は予告なく変わる。取得 0 件や明らかに異常な結果のときは
//       SELECTORS と parseDay() を実 DOM に合わせて調整する。失敗時はアプリ側が
//       固定値 (showSchedule.js の FALLBACK) に自動フォールバックするので、本スクリプトの
//       失敗がアプリを壊すことはない。
//       §0.90 : 現行の itemSelectors は公式 DOM 変更で全て 0 件になっている (2026-08 時点、
//       docs/Cowork依頼_disney-weather_2026-08スケジュール取得_20260803.md 確認済み)。
//       実 DOM は `li > a > div.listTextArea > p.heading3` 構造。セレクタ自体の修正は別タスク。

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// §0.95 : 季節イベント (期間限定) ･ 屋内の判定は runtime と同じ src/data/show-thresholds.js を正とする。
import { isSeasonal, isWeatherless } from '../src/data/show-thresholds.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = resolve(__dirname, '../src/data/schedule');

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0 Safari/537.36 maihama-biyori/1.0 (+https://disney-weather.pages.dev)';
const SLEEP_MS = 3000; // リクエスト間隔 (規約配慮)
const NAV_TIMEOUT = 30000;

const PARKS = ['tdl', 'tds'];

// §0.90 : 予約必須のショーレストランは時刻に関わらず priority:null / kind:'show-restaurant' として
//   別扱いする (build_schedule_2026_08.py / Cowork依頼文の RESTAURANT_SHOWS と同じ判定を踏襲)。
//   name は公式サイト表記 (全角 ・) のまま比較すること (halfwidth 変換前)。
const RESTAURANT_SHOWS = new Set([
  'ミッキーのレインボー・ルアウ',
  'ザ・ダイヤモンド・バラエティマスター',
  'ダッフィー＆フレンズのワンダフル・フレンドシップ',
]);

// 公演名 → priority / kind の分類 (SPEC §3.10 の showPriority 相当)。
// high: 季節限定の昼公演 ・ 花火 (最重要、スコア算定窓に直結)、medium: 屋内 ・ エントリー受付、
// low: 通年のナイト演目 ・ 環境演出。
// §0.90 : 2026-06/2026-08 の公式取得データ (src/data/schedule/*.json、docs/Cowork依頼_...20260803.md の
//   分類テーブル) に合わせて全面改訂。旧ルールは §0.76 で降格済みのハーモニーが high のまま、終了済み
//   演目 (ウィッシュ ・ ジュビレーション) が残存、スカイの priority/kind が実データと逆、
//   【環境演出】が「スパークリング ・ ジュビリー」の広いマッチで high に誤分類、等の食い違いがあった。
const PRIORITY_RULES = [
  { re: /【環境演出】/, priority: 'low', kind: 'environment' },
  // §0.95 : 季節イベントの演目を high にする (Yuka さん方針 2026-09-09 :
  //   「ハロウィーン ･ クリスマス ･ イースター ･ 夏まつりなど、季節イベントっぽいものは high」)。
  //   背景 : Reach for the Stars 終了とスカイ ･ フル ･ オブ ･ カラーズの休止継続で TDL の
  //   priority:high が消え、showWindow が空 → スコアが1日全体の最大値ベースに退化していた。
  //   ここに書くのは会場を公式のショー詳細で確認済みの演目。未登録の季節演目は classify() の
  //   フォールバック (isSeasonal && !isWeatherless → high) が拾うので、窓が空になることはない。
  //   ディズニー ･ ハロウィーン (2026-09-15 〜 10-31)
  { re: /ヴィランズ[・･]ハロウィーン/, priority: 'high', kind: 'parade-day' }, // パークワイド (パレードルート) ･ 屋外 ･ 45分
  { re: /ナイトハイ[・･]ハロウィーン/, priority: 'high', kind: 'fireworks' }, // パークワイド ･ 屋外 ･ 花火 ･ 5分 (両パーク)
  { re: /ディズニー[・･]ハロウィーン[・･]グリーティング/, priority: 'high', kind: 'show-day' }, // メディテレーニアンハーバー ･ 屋外 ･ 15分
  //   ディズニー ･ クリスマス (2026-11-11 〜 12-25)。11月以降のスケジュールは公式が未公開のため
  //   データはまだ無いが、公開されたときに medium で入らないよう先に登録しておく。
  { re: /トイズ[・･]ワンダラス[・･]クリスマス/, priority: 'high', kind: 'parade-day' }, // パークワイド (パレードルート) ･ 屋外 ･ 45分
  { re: /スターブライト[・･]クリスマス/, priority: 'high', kind: 'fireworks' }, // パークワイド ･ 屋外 ･ 花火 ･ 5分 (両パーク)
  { re: /ディズニー[・･]クリスマス[・･]グリーティング/, priority: 'high', kind: 'show-day' }, // メディテレーニアンハーバー ･ 屋外 ･ 15分
  //   お正月 (2026-12-26 〜)。名前に季節キーワードが無いので明示登録する (Yuka さん 2026-11-09 : 正月限定パレード ･ high)
  { re: /ニューデイ[、,]\s*ニュードリームス/, priority: 'high', kind: 'parade-night' }, // 両パーク ･ 20:30
  //   ミニーのファンダーランド (TDL ･ 2027-01-13 〜)。Yuka さん 2026-12-09 : 最重要 (high)。会場 ･ 昼夜は未確認なので kind は show-unknown
  { re: /ミニー[＠@]ファンダーランド/, priority: 'high', kind: 'show-unknown' },
  //   通年 ･ 屋内の演目 (季節キーワードを持たないので下のフォールバックには乗らない)
  { re: /D-Groovationz4/i, priority: 'medium', kind: 'show-indoor' }, // トゥモローランド (ショーベース) ･ 屋内 ･ 25分
  { re: /ハーモニー[・･]イン[・･]カラー/, priority: 'medium', kind: 'parade-day' },
  { re: /スウィーツ[・･]?フルタイム/, priority: 'high', kind: 'show-day' },
  { re: /Reach for the Stars/i, priority: 'high', kind: 'show-day' },
  { re: /スパークリング[・･]ジュビリー/, priority: 'high', kind: 'show-day' },
  { re: /ジャンボリミッキー/, priority: 'medium', kind: 'show-indoor' },
  { re: /エレクトリカルパレード|ドリームライツ/, priority: 'low', kind: 'parade-night' },
  { re: /スカイ[・･]フル[・･]オブ[・･]カラーズ/, priority: 'high', kind: 'fireworks' },
  { re: /ビリーヴ|ナイトハーバー/, priority: 'low', kind: 'show-night' },
  { re: /ダンス[・･]ザ[・･]グローブ/, priority: 'medium', kind: 'show-indoor' },
  { re: /ドリームス[・･]テイク[・･]フライト/, priority: 'medium', kind: 'show-indoor' },
  { re: /マジカルミュージックワールド/, priority: 'medium', kind: 'show-unknown' },
  { re: /ベイマックスのミッション[・･]クールダウン/, priority: 'medium', kind: 'show-unknown' },
];

// §0.95 : tags も見る。「予約が必須」のショーレストランは RESTAURANT_SHOWS に無い新演目でも
//   restaurant 扱いにする (季節イベントのディナーショーが下のフォールバックで high になるのを防ぐ)。
function classify(name, tags = []) {
  if (RESTAURANT_SHOWS.has(name) || tags.includes('予約必須')) {
    return { priority: null, kind: 'show-restaurant' };
  }
  for (const r of PRIORITY_RULES) {
    if (r.re.test(name)) return { priority: r.priority, kind: r.kind };
  }
  // §0.95 : ルール未登録でも季節イベント (期間限定) の屋外演目は high にする。
  //   季節が変わって high 演目が入れ替わるたびに showWindow が空になる事故を防ぐための保険。
  //   屋内 ･ 風の影響を受けない演目 (isWeatherless) は除外する。昼夜は名前から決められないので
  //   kind は show-unknown のまま (kind は parade 判定とレストラン判定にしか使われない)。
  if (isSeasonal(name) && !isWeatherless(name)) return { priority: 'high', kind: 'show-unknown' };
  // 未知の公演: 安全側 (スコア算定窓を広げすぎない) に倒して medium
  return { priority: 'medium', kind: 'show-unknown' };
}

// 公式表記 (全角 ・) を既存データの半角 ･ に統一 (§0.90、build_schedule スクリプトの halfwidth() と同じ)。
const halfwidth = (name) => name.replace(/・/g, '･');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 'YYYY-MM' → その月の 'YYYY-MM-DD' 配列
function daysOfMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const out = [];
  for (let d = 1; d <= last; d += 1) {
    out.push(`${ym}-${String(d).padStart(2, '0')}`);
  }
  return out;
}

const ymd = (date) => date.replace(/-/g, ''); // 2026-07-01 → 20260701

// ブラウザ内で実行する DOM パーサ。公式 DOM 構造に依存するため、
// 変わったらこの関数を実 DOM に合わせて調整する。複数の手がかりを順に試す。
function parseDayInBrowser() {
  const text = (el) => (el?.textContent || '').replace(/\s+/g, ' ').trim();
  const timeRe = /([0-2]?\d:[0-5]\d)/g;

  // 開園 ・ 閉園時刻 (「9:00 - 21:00」「9:00〜21:00」等の表記を拾う)
  let openHour = null;
  let closeHour = null;
  const bodyText = document.body ? document.body.innerText : '';
  const openClose = bodyText.match(/([0-2]?\d:[0-5]\d)\s*[-〜~–]\s*([0-2]?\d:[0-5]\d)/);
  if (openClose) {
    openHour = openClose[1];
    closeHour = openClose[2];
  }

  // ショー ・ パレード項目。代表的なコンテナ候補を順に試す。
  const itemSelectors = [
    '[class*="schedule"] li',
    '[class*="program"] li',
    '[class*="show"] li',
    '.daily-calendar li',
    'main li',
  ];
  let nodes = [];
  for (const sel of itemSelectors) {
    nodes = Array.from(document.querySelectorAll(sel));
    if (nodes.length > 0) break;
  }

  const shows = [];
  const seen = new Set();
  for (const node of nodes) {
    const t = text(node);
    if (!t) continue;
    const times = (t.match(timeRe) || []).filter((x, i, a) => a.indexOf(x) === i);
    if (times.length === 0) continue;
    // 時刻部分を除いた名前 (先頭の名前を採用)
    const name = t.replace(timeRe, '').replace(/[（(].*?[)）]/g, '').trim().slice(0, 40);
    if (!name || name.length < 2) continue;
    const key = name + times.join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    const tags = [];
    if (/プレミアアクセス/.test(t)) tags.push('プレミアアクセス');
    if (/エントリー受付/.test(t)) tags.push('エントリー受付');
    if (/予約/.test(t)) tags.push('予約必須');
    shows.push({ name, times, tags });
  }
  return { openHour, closeHour, shows };
}

async function fetchMonth(ym) {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    console.error(
      'playwright が見つかりません。`npm install` 後に `npx playwright install chromium` を実行してください。',
    );
    process.exit(1);
  }

  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ userAgent: USER_AGENT, locale: 'ja-JP' });
  const page = await ctx.newPage();
  page.setDefaultTimeout(NAV_TIMEOUT);

  const days = {};
  const dates = daysOfMonth(ym);
  console.error(`${ym}: ${dates.length} 日 × ${PARKS.length} パークを取得します (間隔 ${SLEEP_MS}ms)`);

  for (const date of dates) {
    days[date] = {};
    for (const park of PARKS) {
      const url = `https://www.tokyodisneyresort.jp/${park}/daily/calendar/${ymd(date)}/`;
      try {
        await page.goto(url, { waitUntil: 'networkidle' });
        const parsed = await page.evaluate(parseDayInBrowser);
        // §0.90 : classify() は公式表記 (全角 ・) のまま判定し、出力時にだけ半角 ･ へ変換する
        //   (既存 JSON の表記規則に合わせる。RESTAURANT_SHOWS / PRIORITY_RULES も全角基準)。
        const shows = parsed.shows.map((s) => ({ ...s, name: halfwidth(s.name), ...classify(s.name, s.tags) }));
        days[date][park.toUpperCase()] = {
          openHour: parsed.openHour,
          closeHour: parsed.closeHour,
          shows,
        };
        console.error(`  ${date} ${park.toUpperCase()}: ${shows.length} 公演`);
      } catch (e) {
        console.error(`  ${date} ${park.toUpperCase()}: 取得失敗 (${e.message})`);
        days[date][park.toUpperCase()] = { openHour: null, closeHour: null, shows: [] };
      }
      await sleep(SLEEP_MS);
    }
  }

  await browser.close();
  return days;
}

async function main() {
  const ym = process.argv[2];
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) {
    console.error('使い方: npm run fetch-schedule -- YYYY-MM  (例: 2026-07)');
    process.exit(1);
  }

  const days = await fetchMonth(ym);
  // 取得時刻は JST 表記 (実行環境に依存しないよう +09:00 固定で簡易表記)
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 3600 * 1000).toISOString().replace('Z', '+09:00');
  const out = {
    month: ym,
    fetchedAt: jst,
    source: 'https://www.tokyodisneyresort.jp/{tdl|tds}/daily/calendar/{YYYYMMDD}/',
    days,
  };

  await mkdir(OUT_DIR, { recursive: true });
  const outPath = resolve(OUT_DIR, `${ym}.json`);
  await writeFile(outPath, `${JSON.stringify(out, null, 2)}\n`, 'utf-8');
  console.error(`保存しました: ${outPath}`);
}

// §0.95 : classify を単体テストできるように、直接実行されたときだけ main() を走らせる
//   (`import` しただけで使い方メッセージを出して exit するのを防ぐ)。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

export { classify, PRIORITY_RULES, RESTAURANT_SHOWS };

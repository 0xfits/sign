#!/usr/bin/env node
/**
 * 下载 Binance data.binance.vision 月度 1h klines，合并成回测用的 JSON。
 *
 * 用法：node scripts/fetch-data.mjs [--symbols BTCUSDT,ETHUSDT] [--from 2022-01] [--to 2026-11] [--out data]
 * 产出：data/{btc,eth}_{spot,futures}.json —— [[t, o, h, l, c, v], ...]
 *       spot  → https://data.binance.vision/data/spot/monthly/klines/<SYM>/1h/<SYM>-1h-YYYY-MM.zip
 *       futures → https://data.binance.vision/data/futures/um/monthly/klines/<SYM>/1h/<SYM>-1h-YYYY-MM.zip
 * 缺失的月份（尚未发布 / 404）会跳过并打印提示。要求本机有 curl 与 unzip。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
};

const SYMBOLS = arg('symbols', 'BTCUSDT,ETHUSDT').split(',').map((s) => s.trim()).filter(Boolean);
const FROM = arg('from', '2022-01');
const TO = arg('to', '2026-11');
const OUT_DIR = path.resolve(ROOT, arg('out', 'data'));
const TMP = path.join(OUT_DIR, '.zips');
const BASE = 'https://data.binance.vision/data';

const months = () => {
  const [fy, fm] = FROM.split('-').map(Number);
  const [ty, tm] = TO.split('-').map(Number);
  const out = [];
  for (let y = fy, m = fm; y < ty || (y === ty && m <= tm); m === 12 ? (y += 1, m = 1) : (m += 1)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
  }
  return out;
};

const download = (url, dest) => {
  try {
    execFileSync('curl', ['-fsSL', '--max-time', '180', '-o', dest, url], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
};

/** zip 内 CSV → [[t,o,h,l,c,v], ...]；时间戳统一成毫秒（个别月份是微秒） */
const parseZip = (zipPath) => {
  const csv = execFileSync('unzip', ['-p', zipPath], { maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
  const rows = [];
  for (const line of csv.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    const cols = s.split(',');
    let t = Number(cols[0]);
    if (!Number.isFinite(t)) continue; // header 行
    if (t > 1e14) t = Math.round(t / 1000);
    rows.push([t, +cols[1], +cols[2], +cols[3], +cols[4], +cols[5]]);
  }
  return rows;
};

const run = () => {
  fs.mkdirSync(TMP, { recursive: true });
  const allMonths = months();
  for (const sym of SYMBOLS) {
    for (const kind of ['spot', 'futures']) {
      const key = `${sym.replace(/USDT$/i, '').toLowerCase()}_${kind}`;
      const rows = [];
      let missing = 0;
      for (const ym of allMonths) {
        const dir = kind === 'spot' ? 'spot' : 'futures/um';
        const url = `${BASE}/${dir}/monthly/klines/${sym}/1h/${sym}-1h-${ym}.zip`;
        const zip = path.join(TMP, `${key}-${ym}.zip`);
        if (!fs.existsSync(zip) && !download(url, zip)) { missing += 1; continue; }
        rows.push(...parseZip(zip));
      }
      rows.sort((a, b) => a[0] - b[0]);
      const dedup = rows.filter((r, i) => i === 0 || r[0] !== rows[i - 1][0]);
      const dest = path.join(OUT_DIR, `${key}.json`);
      fs.writeFileSync(dest, JSON.stringify(dedup));
      console.log(`${key}: ${dedup.length} bars${missing ? ` （缺 ${missing} 个月）` : ''} → ${path.relative(ROOT, dest)}`);
    }
  }
};

run();

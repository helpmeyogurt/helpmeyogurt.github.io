// car 국내 월간 판매 수집 — GitHub Actions 일 1회 (0901 국산/수입 최신월 스냅샷).
//  · 소스가 월 단위 갱신이라 최신월만 수집 — 과거월 조회는 앱이 기존 라이브 크롤 폴백.
//  · 2026-12 다나와 개편(Next.js): 주소 /auto/record, 브라우저형 헤더 필요, 표 데이터는 페이지에 실린 RSC 페이로드의 rows[]에서 읽음.
//  · dateKey는 매 실행 갱신(변경 없어도 커밋) — 앱의 "최근 수집분" 신선도 판정용.
//  · 월별 보관: car/month/<년월>.json — 앱에 담긴 기록 이후의 지난달 조회용.
//  · 출력: car/month.json {dateKey, generated, kor:{ym,label,items[50]}, imp:{ym,label,items[50]}}
//
// 사용: node collect_car_month.js [출력파일=car/month.json]
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const zlib = require('zlib');

const OUT = process.argv[2] || 'car/month.json';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function req(url, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const r = mod.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'GET',
      headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'ko-KR,ko;q=0.9', 'Accept-Encoding': 'gzip',
        'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none', 'Upgrade-Insecure-Requests': '1' },
      timeout: 45000,
    }, (res) => {
      if (res.statusCode >= 301 && res.statusCode <= 308 && res.headers.location && (opts._redir || 0) < 3) {
        res.resume();
        return resolve(req(new URL(res.headers.location, url).href, Object.assign({}, opts, { _redir: (opts._redir || 0) + 1 })));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode + ' ' + u.hostname)); }
      const ch = [];
      res.on('data', c => ch.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(ch);
        const enc = res.headers['content-encoding'];
        try {
          if (enc === 'gzip') resolve(zlib.gunzipSync(buf).toString('utf8'));
          else if (enc === 'deflate') resolve(zlib.inflateSync(buf).toString('utf8'));
          else if (enc === 'br') resolve(zlib.brotliDecompressSync(buf).toString('utf8'));
          else resolve(buf.toString('utf8'));
        } catch (e) { reject(e); }
      });
    });
    r.on('error', reject);
    r.on('timeout', function () { r.destroy(new Error('timeout ' + u.hostname)); });
    r.end();
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
function kstNow() { return new Date(Date.now() + 9 * 3600 * 1000); }
const p2 = n => (n < 10 ? '0' : '') + n;
function dateKey() { const d = kstNow(); return '' + d.getUTCFullYear() + p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()); }
function genStamp() { const d = kstNow(); return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()) + ' ' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ' KST'; }

const BASE = 'https://auto.danawa.com/auto/record';
const BRAND_K = '303,304,307,312,316,326,321,322,337';
// 구버전 앱 렌더러가 아는 수입 브랜드(모르는 코드는 brandCode()에서 예외 → 화면 안 뜸)
const BRAND_F_OLD = '362,349,371,376,413,422,459,367,394,399,381,440,390,385,358,427,491,486,514,509,500,610,569,573,546,587,611,583';
// + BYD(380)·폴스타(458)·지커(586)·GMC(602)·페라리(436): 예전 목록에 빠져 있어 BYD 등이 순위에서 통째로 누락됐음(2026-11-10)
const BRAND_F = BRAND_F_OLD + ',380,458,586,602,436';
const OLD_SET = new Set(BRAND_F_OLD.split(','));

const K_SET = new Set(BRAND_K.split(','));
const F_SET = new Set(BRAND_F.split(','));

// 페이지에 실린 RSC 페이로드(self.__next_f.push) → { ym, rows[] }
function parsePage(html) {
  let rsc = '';
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)<\/script>/g)) {
    try { rsc += JSON.parse('"' + m[1] + '"'); } catch (e) { /* 깨진 조각은 건너뜀 */ }
  }
  const mm = /"tab":"Model"[^{}]*?"month":"(\d{4})-(\d{2})-00"/.exec(rsc);
  const i = rsc.indexOf('"rows":[{"rank":');
  let rows = [];
  if (i >= 0) {
    const st = i + 7;
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let k = st; k < rsc.length; k++) {
      const c = rsc[k];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') { depth--; if (depth === 0) { end = k + 1; break; } }
    }
    if (end > 0) rows = JSON.parse(rsc.slice(st, end));
  }
  return { ym: mm ? mm[1] + mm[2] : '', rows };
}
// rows → 앱 형식. allow에 있는 브랜드만 남기고 순위를 다시 매김(예전엔 브랜드 지정 조회라 순위가 연속이었음)
function carItems(rows, allow) {
  const items = [];
  for (const r of rows) {
    if (!r || !r.name || !r.model || !allow.has(String(r.brand)) || !(r.count > 0)) continue;
    items.push({
      title: String(r.name).trim(), bcode: String(r.brand), rank: String(items.length + 1),
      img: 'https://autoimg.danawa.com/photo/' + r.model + '/model_200.png',
      sale: Number(r.count).toLocaleString('en-US'), share: r.share + '%',
    });
    if (items.length >= 50) break;
  }
  return items;
}
const label = ym => ym.slice(0, 4) + '년 ' + ym.slice(4) + '월';

// 최신 집계월 순위. 달은 열렸는데 순위가 아직 비어 있으면(2026-12: 수입 11월이 빈 페이지) 직전 달로 내려가며 다시 받음.
async function latest(nation, allow, name) {
  let pg = parsePage(await req(BASE + '?Tab=Model&Nation=' + nation));
  if (!pg.ym) throw new Error(name + ' 최신월 감지 실패');
  let ym = pg.ym, items = carItems(pg.rows, allow);
  for (let back = 0; items.length < 30 && back < 3; back++) {
    const y = Number(ym.slice(0, 4)), m = Number(ym.slice(4));
    const prevYm = m === 1 ? (y - 1) + '12' : '' + y + p2(m - 1);
    console.log(name + ' ' + ym + ' 집계 전(' + items.length + '건) → ' + prevYm + ' 조회');
    await sleep(1500);
    pg = parsePage(await req(BASE + '?Tab=Model&Nation=' + nation + '&Month=' + prevYm.slice(0, 4) + '-' + prevYm.slice(4) + '-00'));
    ym = prevYm;
    items = pg.ym === prevYm ? carItems(pg.rows, allow) : [];   // 달 지정이 무시되면 쓰지 않음
  }
  if (items.length < 30) throw new Error(name + ' 파싱 부족: ' + items.length);
  return { ym, items };
}

(async () => {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const out = { dateKey: dateKey(), generated: genStamp() };

  // 1) 국산 최신월 (Month를 안 주면 최신 집계월이 열림)
  const pk = await latest('domestic', K_SET, '국산');
  const itemsK = pk.items;
  out.kor = { ym: pk.ym, label: label(pk.ym), items: itemsK };

  // 2) 수입 최신월
  await sleep(1500);
  const pf = await latest('export', F_SET, '수입');
  const itemsF = pf.items;
  // imp = 구버전 앱용(아는 브랜드만), impAll = 새 앱용(전체). 순위는 전체 기준 그대로(구버전 목록엔 빈 순위가 생길 수 있음)
  out.imp = { ym: pf.ym, label: label(pf.ym), items: itemsF.filter(x => OLD_SET.has(x.bcode)) };
  out.impAll = { ym: pf.ym, label: label(pf.ym), items: itemsF };

  // 이미 더 최근 달이 들어 있으면(수동 입력 등) 덮어쓰지 않음.
  // 수동 입력분(src 표기 있음)은 다나와가 같은 달을 올려도 그대로 둠 — 다음 달 집계가 올라오면 자동으로 교체.
  try {
    const prev = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    for (const k of ['kor', 'imp', 'impAll']) {
      if (!prev[k] || !out[k]) continue;
      if (String(prev[k].ym) > String(out[k].ym)) { out[k] = prev[k]; console.log(k + ': 기존 ' + prev[k].ym + '이 더 최근 → 유지'); }
      else if (prev[k].src && String(prev[k].ym) === String(out[k].ym)) { out[k] = prev[k]; console.log(k + ': ' + prev[k].ym + ' 수동 입력분 → 유지'); }
    }
    if (!prev.impAll && prev.imp && String(prev.imp.ym) > String(out.impAll.ym)) out.impAll = prev.imp;
  } catch (e) { /* 이전 파일 없음 */ }

  fs.writeFileSync(OUT, JSON.stringify(out));

  // 월별 보관: <출력폴더>/month/<년월>.json {kor?, impAll?} — 최신월이 넘어간 뒤에도 지난달을 조회할 수 있게.
  // 국산·수입의 최신월이 다를 수 있어 같은 달 파일에 각각 채워 넣는다. 내용이 같으면 다시 쓰지 않음.
  const dir = path.join(path.dirname(OUT), 'month');
  fs.mkdirSync(dir, { recursive: true });
  for (const k of ['kor', 'impAll']) {
    if (!out[k] || !/^\d{6}$/.test(String(out[k].ym))) continue;
    const mf = path.join(dir, out[k].ym + '.json');
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch (e) { /* 새 달 */ }
    if (JSON.stringify(cur[k]) === JSON.stringify(out[k])) continue;
    cur[k] = out[k];
    fs.writeFileSync(mf, JSON.stringify(cur));
    console.log('월별 보관: ' + mf + ' ' + k + ' ' + out[k].items.length);
  }
  console.log('저장: ' + OUT + ' (kor ' + out.kor.ym + '=' + out.kor.items.length + ', imp ' + out.imp.ym + '=' + out.imp.items.length + '/' + out.impAll.items.length + ', ' + Math.round(fs.statSync(OUT).size / 1024) + 'KB)');
})().catch(e => {
  console.error('수집 실패: ' + e.message);
  // --keep-on-fail (워크플로 마지막 시도): 원본(다나와) 장애가 길어질 때, 기존 파일의 국산 집계월이
  // 두 달 전 이후면(새 달 집계는 월초에 늦게 올라옴) 데이터는 그대로 두고 dateKey만 갱신 → 앱 신선도 검사(2일)를 통과해 수집분을 계속 표시.
  // 그보다 오래된 데이터면 갱신하지 않음. srcFail = 원본 실패 기록.
  if (process.argv.includes('--keep-on-fail')) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT, 'utf8'));
      const k = dateKey(), y = Number(k.slice(0, 4)), m = Number(k.slice(4, 6));
      const lastYm = m <= 2 ? (y - 1) + p2(m + 10) : '' + y + p2(m - 2);   // 두 달 전
      if (prev.kor && String(prev.kor.ym) >= lastYm) {
        prev.dateKey = k; prev.srcFail = genStamp();
        fs.writeFileSync(OUT, JSON.stringify(prev));
        console.log('원본 실패 — 기존 국산 ' + prev.kor.ym + ' 유지, dateKey ' + k + '로 갱신');
        process.exit(0);
      }
      console.log('기존 국산 ' + (prev.kor && prev.kor.ym) + '이 ' + lastYm + '보다 오래됨 → 갱신 안 함');
    } catch (_) { /* 이전 파일 없음 */ }
  }
  process.exit(1);
});

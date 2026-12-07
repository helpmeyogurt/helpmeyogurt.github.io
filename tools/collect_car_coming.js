// car 신차 출시예정 수집 — GitHub Actions 일 1회 (0913).
//  · 2026-12 다나와 개편(Next.js): 주소 /newcar/search?Tab=coming, 브라우저형 헤더 필요.
//  · 목록은 한 번에 30건만 서버 렌더되고 페이지 번호는 무시됨 → 브랜드 묶음(Brand=a,b,c)으로 나눠 받아 합침.
//    묶음 결과가 30건을 넘으면 반으로 쪼개 다시 받음.
//  · 출력: car/coming.json {dateKey, generated, items:[{id,name,brand,bcode,img,date,price,summary}]}
//
// 사용: node collect_car_coming.js [출력파일=car/coming.json]
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');

const OUT = process.argv[2] || 'car/coming.json';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BASE = 'https://auto.danawa.com/newcar/search?Tab=coming';
// 알려진 브랜드 코드(국산 + 수입). 여기에 없는 브랜드는 전체 목록 첫 화면·이전 수집분에서 보충한다.
const BRANDS = ('303,304,307,312,316,321,322,326,337,'
  + '362,349,371,376,413,422,459,367,394,399,381,440,390,385,358,427,491,486,514,509,500,610,569,573,546,587,611,583,'
  + '380,458,586,602,436,550').split(',');
const PAGE = 30;

function get(url, redir) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const r = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'GET',
      headers: {
        'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ko-KR,ko;q=0.9', 'Accept-Encoding': 'gzip',
        'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none', 'Upgrade-Insecure-Requests': '1',
      },
      timeout: 45000,
    }, (res) => {
      if (res.statusCode >= 301 && res.statusCode <= 308 && res.headers.location && (redir || 0) < 3) {
        res.resume();
        return resolve(get(new URL(res.headers.location, url).href, (redir || 0) + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const ch = [];
      res.on('data', c => ch.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(ch);
        try {
          if (res.headers['content-encoding'] === 'gzip') resolve(zlib.gunzipSync(buf).toString('utf8'));
          else resolve(buf.toString('utf8'));
        } catch (e) { reject(e); }
      });
    });
    r.on('error', reject);
    r.on('timeout', function () { r.destroy(new Error('timeout')); });
    r.end();
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
function kstNow() { return new Date(Date.now() + 9 * 3600 * 1000); }
const p2 = n => (n < 10 ? '0' : '') + n;
function dateKey() { const d = kstNow(); return '' + d.getUTCFullYear() + p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()); }
function genStamp() { const d = kstNow(); return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()) + ' ' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ' KST'; }
const strip = s => String(s || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

// 페이지 → { total(조건에 맞는 전체 건수), items[] }. 카드는 서버 렌더된 <li> 기준.
function parsePage(html) {
  const tm = /\\"totalCount\\":(\d+)/.exec(html) || /"totalCount":(\d+)/.exec(html);
  const body = html.replace(/<script[\s\S]*?<\/script>/g, '');
  const items = [];
  for (const c of body.split('<li').slice(1)) {
    try {
      const idm = /href="\/auto\/model\?Model=(\d+)" aria-label=/.exec(c);
      if (!idm) continue;
      const it = { id: idm[1] };
      it.name = strip((/<img alt="([^"]*)"[^>]*photo\/\d+\/model_/.exec(c) || [])[1]);
      const bm = /<img alt="([^"]*)"[^>]*photo\/brand\/(\d+)_40\.png/.exec(c);
      it.brand = bm ? strip(bm[1]) : '';
      it.bcode = bm ? bm[2] : '';
      it.img = 'https://autoimg.danawa.com/photo/' + it.id + '/model_200.png';
      const spans = (c.match(/<span[^>]*>[\s\S]*?<\/span>/g) || []).map(strip).filter(Boolean);
      const di = spans.findIndex(x => /^\d{4}\.\d{2}\.?\s*출시$/.test(x));
      it.date = di >= 0 ? spans[di].replace(/\s*출시$/, '') : '';
      // 가격: "출고가 <strong>4,360</strong>만원~" 또는 "가격미정"
      const pm = /<span[^>]*>출고가<\/span>\s*<strong[^>]*>([\s\S]*?)<\/strong>\s*([^<]*)/.exec(c);
      it.price = pm ? '출고가' + strip(pm[1]) + ' ' + strip(pm[2]) : (c.indexOf('가격미정') >= 0 ? '가격미정' : '');
      // 요약: 출시 시기 뒤의 스펙 스팬 앞 3개(차급 · 연료 · 배기량). 버튼 문구는 제외.
      it.summary = (di >= 0 ? spans.slice(di + 1) : spans).filter(x => x !== '출고가' && !/상담신청|견적/.test(x)).slice(0, 3).join(' · ');
      if (it.id && it.name) items.push(it);
    } catch (e) { /* 카드 파싱 실패는 건너뜀 */ }
  }
  return { total: tm ? Number(tm[1]) : -1, items, html };
}

(async () => {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const byId = new Map();
  const add = list => { for (const it of list) if (!byId.has(it.id)) byId.set(it.id, it); };

  // 1) 전체 목록 첫 화면: 전체 건수 + 처음 보는 브랜드 코드 확보
  const first = parsePage(await get(BASE));
  if (first.items.length < 5) throw new Error('출시예정 첫 화면 파싱 부족: ' + first.items.length);
  add(first.items);
  const brands = new Set(BRANDS);
  first.items.forEach(it => it.bcode && brands.add(it.bcode));
  for (const m of first.html.matchAll(/brandNo[^0-9]{1,4}(\d{3})(?!\d)/g)) brands.add(m[1]);   // 페이지에 실린 브랜드 번호(목록에 없는 신규 브랜드 대비)
  try { JSON.parse(fs.readFileSync(OUT, 'utf8')).items.forEach(it => it.bcode && brands.add(String(it.bcode))); } catch (e) { /* 이전 파일 없음 */ }

  // 2) 브랜드 묶음으로 나눠 받기 (넘치면 반으로 쪼갬)
  const all = [...brands];
  const queue = [];
  for (let i = 0; i < all.length; i += 8) queue.push(all.slice(i, i + 8));
  let reqs = 1;
  while (queue.length) {
    const g = queue.shift();
    await sleep(1200);
    const pg = parsePage(await get(BASE + '&Brand=' + g.join(',')));
    reqs++;
    add(pg.items);
    if (pg.total > pg.items.length && pg.items.length >= PAGE && g.length > 1) {
      const h = Math.ceil(g.length / 2);
      queue.push(g.slice(0, h), g.slice(h));
    } else if (pg.total > pg.items.length && g.length === 1) {
      console.log('브랜드 ' + g[0] + ': ' + pg.total + '건 중 ' + pg.items.length + '건만 수집(한 화면 한도)');
    }
  }

  // 3) 아직 모자라면 모르는 브랜드가 있는 것 → 브랜드 번호 대역(300~699)에서 안 써 본 번호를 40개씩 훑음
  if (first.total > 0 && byId.size < first.total) {
    const rest = [];
    for (let n = 300; n < 700; n++) if (!brands.has(String(n))) rest.push(String(n));
    for (let i = 0; i < rest.length && byId.size < first.total; i += 40) queue.push(rest.slice(i, i + 40));
    while (queue.length && byId.size < first.total) {
      const g = queue.shift();
      await sleep(1200);
      const pg = parsePage(await get(BASE + '&Brand=' + g.join(',')));
      reqs++;
      add(pg.items);
      if (pg.total > pg.items.length && pg.items.length >= PAGE && g.length > 1) {
        const h = Math.ceil(g.length / 2);
        queue.push(g.slice(0, h), g.slice(h));
      }
    }
  }

  const items = [...byId.values()];
  if (items.length < 20) throw new Error('출시예정 파싱 부족: ' + items.length);
  if (first.total > 0 && items.length < first.total) console.log('미수집 ' + (first.total - items.length) + '건(목록에 없는 브랜드 코드일 수 있음)');

  // 표시 순서: 원본 기본 정렬(첫 화면 30건) 그대로, 나머지는 받은 순서로 뒤에 붙음

  const out = { dateKey: dateKey(), generated: genStamp(), items };
  fs.writeFileSync(OUT, JSON.stringify(out));
  console.log('저장: ' + OUT + ' (' + items.length + '건/전체 ' + first.total + ', 요청 ' + reqs + '회, ' + Math.round(fs.statSync(OUT).size / 1024) + 'KB)');
})().catch(e => { console.error('수집 실패: ' + e.message); process.exit(1); });

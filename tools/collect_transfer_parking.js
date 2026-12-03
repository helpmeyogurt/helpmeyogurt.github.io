// 지하철 환승주차장 목록 수집 (주 1회 권장)
//  1) 국가철도공단 운영기관별 환승주차장 CSV 13종(data.go.kr 파일데이터, 키 불필요) → 병합·중복 제거
//  2) 실시간 연계 매칭
//     · 서울: 서울시 공영주차장 실시간 API(GetParkingInfo) — env SEOUL_KEY
//     · 전국: 한국교통안전공단 주차정보 API(B553881/Parking_v1) — env DATAGO_KEY
//       실시간 목록(PrkRealtimeInfo)은 ID만 주므로, 시설 목록(PrkSttusInfo, 약 190만 행·필터 없음)을
//       5,000행씩 넘기며 실시간 ID에 해당하는 시설(이름·주소·좌표)만 모아 둔다(전부 찾으면 조기 종료).
//  출력: <out>/transfer_parking.json.enc  { generated, count, realtime, lots:[...] } — 전용 키(SUBWAY_KEY)로 암호화
//        <out>/ts_index.json         실시간 ID → 시설 정보 (실시간 수집기가 재사용)
//
// 사용: node collect_transfer_parking.js [출력폴더=subway]
'use strict';
const fs = require('fs');
const path = require('path');
const { writeEnc } = require('./subway_crypt');

const OUT = process.argv[2] || 'subway';
const SEOUL_KEY = (process.env.SEOUL_KEY || '').trim();
const DATAGO_KEY = (process.env.DATAGO_KEY || '').trim();
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36' };
const TS = 'https://apis.data.go.kr/B553881/Parking_v1';

// 국가철도공단_<운영기관/노선>_환승주차장 (data.go.kr 파일데이터 번호)
const KRIC = ['15086926', '15086927', '15086928', '15086929', '15086925', '15086920', '15086921', '15086922',
  '15086924', '15086912', '15086917', '15086910', '15086919'];

const sleep = ms => new Promise(r => setTimeout(r, ms));
const kst = () => new Date(Date.now() + 9 * 3600e3).toISOString().replace('T', ' ').slice(0, 16) + ' KST';
const mask = s => String(s).replace(/serviceKey=[^&\s]+/g, 'serviceKey=***').replace(/:8088\/[^/]+\//, ':8088/***/');

async function fetchT(url, opt = {}, ms = 60000) {
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...opt, signal: ac.signal, headers: { ...UA, ...(opt.headers || {}) } }); }
  finally { clearTimeout(to); }
}

function parseCSV(t) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows.filter(r => r.length > 1);
}

// data.go.kr 파일데이터 다운로드 (페이지 → 다운로드 정보 → 파일). CSV는 대부분 CP949.
async function downloadFileData(id) {
  const page = await (await fetchT(`https://www.data.go.kr/data/${id}/fileData.do`)).text();
  const m = page.match(/fn_fileDataDown\('(\d+)', '(uddi:[^']+)', '([^']*)','(\d+)'/);
  if (!m) throw new Error('다운로드 정보 없음 ' + id);
  const info = await (await fetchT('https://www.data.go.kr/tcs/dss/selectFileDataDownload.do', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `publicDataDetailPk=${m[2]}&publicDataPk=${id}&atchFileId=${m[3]}&fileDetailSn=${m[4]}&publicDataTyCode=PR0051`,
  })).json();
  const buf = Buffer.from(await (await fetchT(`https://www.data.go.kr/cmm/cmm/fileDownload.do?atchFileId=${info.atchFileId}&fileDetailSn=${info.fileDetailSn}`)).arrayBuffer());
  let txt = buf.toString('utf8');
  if (txt.includes('�')) txt = new TextDecoder('euc-kr').decode(buf);
  return parseCSV(txt.replace(/^﻿/, ''));
}

const num = s => Number(String(s || '').replace(/[^\d]/g, '')) || 0;
// strict: 괄호 안(동/서/상 등 구분)과 '역'은 살리고 공통어만 제거 / loose: 괄호·'역'까지 제거
const strict = s => String(s || '').replace(/\((시|구)\)\s*$/, '').replace(/공영|주차장|환승|노외|광역|센터|\s|[()]/g, '');
const norm = s => String(s || '').replace(/\(.*?\)/g, '').replace(/공영|주차장|환승|노외|광역|센터|역|\s/g, '');
const capOk = (a, b) => !a || !b || Math.abs(a - b) <= Math.max(10, a * 0.2);

async function seoulLots() {
  if (!SEOUL_KEY) return [];
  const r = await fetchT(`http://openapi.seoul.go.kr:8088/${encodeURIComponent(SEOUL_KEY)}/json/GetParkingInfo/1/1000/`);
  const j = await r.json();
  const rows = (j.GetParkingInfo && j.GetParkingInfo.row) || [];
  const m = new Map();
  for (const x of rows) if (!m.has(x.PKLT_CD)) m.set(x.PKLT_CD, x);
  return [...m.values()].map(x => ({ code: x.PKLT_CD, name: x.PKLT_NM, total: num(x.TPKCT), live: /존재/.test(x.PRK_STTS_NM || '') }));
}

async function tsRealtimeIds() {
  const ids = [];
  for (let p = 1; p < 50; p++) {
    const j = await (await fetchT(`${TS}/PrkRealtimeInfo_v1?serviceKey=${encodeURIComponent(DATAGO_KEY)}&pageNo=${p}&numOfRows=1000&format=2`)).json();
    const rows = j.PrkRealtimeInfo || [];
    ids.push(...rows.map(r => r.prk_center_id));
    if (rows.length < 1000) break;
  }
  return ids;
}

// 실시간 ID → 시설 정보. 기존 인덱스를 재사용하고, 빠진 ID가 있을 때만 시설 목록을 넘긴다.
// 시설 목록은 깊은 페이지가 느려서(실측 약 40초/5,000행, 전체 약 390페이지 ≈ 4~5시간) 한 번에 MAX_PAGES까지만 넘기고
// 다음 실행에서 이어서 넘긴다(<out>/ts_index_state.json). 몇 주 돌면 인덱스가 완성되고, 이후엔 새 ID만 찾는다.
async function tsIndex(ids, prevFile) {
  let idx = {};
  try { idx = JSON.parse(fs.readFileSync(prevFile, 'utf8')); } catch (e) { /* 최초 */ }
  const want = new Set(ids.filter(id => !idx[id]));
  if (!want.size) return idx;
  const stateFile = prevFile.replace(/ts_index\.json$/, 'ts_index_state.json');
  let state = { next: 1 };
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (e) { /* 최초 */ }
  const MAX_PAGES = +(process.env.TS_MAX_PAGES || 100);
  const N = 5000;
  let total = Infinity, done = 0;
  let p = state.next || 1;
  for (; want.size && done < MAX_PAGES; p++, done++) {
    if ((p - 1) * N >= total) { p = 0; continue; }   // 끝까지 갔으면 처음부터 다시(새 ID 대비)
    let j = null;
    for (let a = 0; a < 4 && !j; a++) {
      try { j = await (await fetchT(`${TS}/PrkSttusInfo_v1?serviceKey=${encodeURIComponent(DATAGO_KEY)}&pageNo=${p}&numOfRows=${N}&format=2`, {}, 90000)).json(); }
      catch (e) { await sleep(5000); }
    }
    if (!j) { console.log('시설 목록 page', p, '실패 — 여기까지 결과로 진행'); break; }
    total = +j.totalCount;
    const rows = j.PrkSttusInfo || [];
    if (!rows.length) { p = 0; done = MAX_PAGES; continue; }   // 끝 → 다음 실행은 1페이지부터
    for (const x of rows) {
      if (!want.has(x.prk_center_id)) continue;
      idx[x.prk_center_id] = { n: x.prk_plce_nm, a: x.prk_plce_adres, sido: x.prk_plce_adres_sido, sgg: x.prk_plce_adres_sigungu,
        lat: +x.prk_plce_entrc_la, lng: +x.prk_plce_entrc_lo, cap: +x.prk_cmprt_co };
      want.delete(x.prk_center_id);
    }
    if (p % 20 === 0) console.log('시설 목록', p, '페이지, 남은 실시간 ID', want.size);
  }
  fs.writeFileSync(stateFile, JSON.stringify({ next: p, total: Number.isFinite(total) ? total : null, missing: want.size, at: kst() }));
  return idx;
}

(async () => {
  if (!DATAGO_KEY) throw new Error('DATAGO_KEY 미설정');
  fs.mkdirSync(OUT, { recursive: true });

  // 1) 환승주차장 목록
  const map = new Map();
  for (const id of KRIC) {
    try {
      const [h, ...rs] = await downloadFileData(id);
      for (const r of rs) {
        const o = Object.fromEntries(h.map((k, i) => [k.trim(), (r[i] || '').trim()]));
        const key = [o.철도운영기관명, o.선명, o.역명, o.환승주차장명].join('|');
        if (!map.has(key)) map.set(key, o);
      }
    } catch (e) { console.log('CSV 실패', id, mask(e.message)); }
    await sleep(300);
  }
  if (map.size < 100) throw new Error('환승주차장 목록 부족: ' + map.size);

  // 2) 실시간 매칭 재료
  const seoul = await seoulLots();
  const ids = await tsRealtimeIds();
  const idxFile = path.join(OUT, 'ts_index.json');
  const idx = await tsIndex(ids, idxFile);
  fs.writeFileSync(idxFile, JSON.stringify(idx));
  const tsList = Object.entries(idx).map(([id, v]) => ({ id, ...v, key: norm(v.n) }));

  // 실시간 키 → 처음 매칭된 주차장. 이름이 다른 주차장이 같은 키를 나눠 갖지 않게 하되,
  // 같은 주차장이 두 운영기관에 중복 등재된 경우(면수 동일, 예: 도봉산역)는 공유 허용
  const used = new Map();
  const free = (k, name, spaces) => { const u = used.get(k); return !u || u.name === name || (spaces && u.spaces === spaces); };
  // 방향 구분자(동/서/남/북/상/하)가 있으면 상대 이름에도 같은 구분자가 있어야 함
  const dirOf = s => (String(s).match(/((동|서|남|북|상|하))/) || [])[1] || '';
  const dirOk = (a, b) => !dirOf(a) || dirOf(a) === dirOf(b);
  const lots = [...map.values()].map((o, i) => {
    const nm = norm(o.환승주차장명), st = norm(o.역명);
    const lot = {
      id: 'L' + String(i + 1).padStart(3, '0'), op: o.철도운영기관명, line: o.선명, station: o.역명.replace(/\(.*\)/, ''),
      stationFull: o.역명, name: o.환승주차장명, exit: o.출구번호, spaces: num(o.주차면수),
      hours: o.운영시간_평일 || '', hoursHoliday: o.운영시간_휴일 || '', fee: o.주차요금 || '', monthly: o.월정기권 || '',
      manager: o.환승주차장운영기관 || '', tel: o.전화번호 || '', rt: null,
    };
    // 이름이 너무 일반적이면(예: '환승주차장' → 정규화 후 빈 문자열) 오매칭 위험 → 매칭 안 함
    if (nm.length < 2) return lot;
    const sk = strict(o.환승주차장명);
    // 서울시 실시간: ① 엄격 이름 일치 ② 느슨한 이름 일치 + 면수 근사
    const s = seoul.find(x => x.live && strict(x.name) === sk && free('s' + x.code, o.환승주차장명, lot.spaces) && dirOk(o.환승주차장명, x.name))
      || seoul.find(x => x.live && norm(x.name) === nm && capOk(lot.spaces, x.total) && free('s' + x.code, o.환승주차장명, lot.spaces) && dirOk(o.환승주차장명, x.name));
    if (s) { if (!used.has('s' + s.code)) used.set('s' + s.code, { name: o.환승주차장명, spaces: lot.spaces }); lot.rt = { src: 'seoul', key: s.code }; return lot; }
    // 교통안전공단 실시간: ① 엄격 이름 일치 + 면수 근사 ② 느슨한 이름 일치 + 면수 근사
    const t = tsList.find(x => strict(x.n) === sk && capOk(lot.spaces, x.cap) && free('t' + x.id, o.환승주차장명, lot.spaces) && dirOk(o.환승주차장명, x.n))
      || tsList.find(x => x.key === nm && capOk(lot.spaces, x.cap) && free('t' + x.id, o.환승주차장명, lot.spaces) && dirOk(o.환승주차장명, x.n));
    if (t) { if (!used.has('t' + t.id)) used.set('t' + t.id, { name: o.환승주차장명, spaces: lot.spaces }); lot.rt = { src: 'ts', key: t.id }; lot.lat = t.lat; lot.lng = t.lng; }
    return lot;
  });

  const out = { generated: kst(), count: lots.length, realtime: lots.filter(l => l.rt).length, lots };
  writeEnc(path.join(OUT, 'transfer_parking.json.enc'), out);
  console.log(`저장: 환승주차장 ${lots.length}곳, 실시간 연계 ${out.realtime}곳 (서울 ${lots.filter(l => l.rt && l.rt.src === 'seoul').length}, 전국 ${lots.filter(l => l.rt && l.rt.src === 'ts').length})`);
})().catch(e => { console.error('수집 실패:', mask(e.message || e)); process.exit(1); });

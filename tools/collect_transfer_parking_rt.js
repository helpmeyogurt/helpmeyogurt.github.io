// 지하철 환승주차장 실시간 주차 가능 대수 (20분 주기 — 상주 루프 INLINE용)
//  · 입력: <dir>/transfer_parking.json.enc (collect_transfer_parking.js 결과)
//  · 서울시 GetParkingInfo 1회 + 교통안전공단 PrkRealtimeInfo 약 5회 호출
//  · 출력: <dir>/transfer_parking_rt.json.enc  { generated, count, rt: { <lotId>: { avail, total, used, t } } }
//
// 사용: node collect_transfer_parking_rt.js [폴더=subway]
'use strict';
const fs = require('fs');
const path = require('path');
const { writeEnc, readEnc } = require('./subway_crypt');

const DIR = process.argv[2] || 'subway';
const SEOUL_KEY = (process.env.SEOUL_KEY || '').trim();
const DATAGO_KEY = (process.env.DATAGO_KEY || '').trim();
const TS = 'https://apis.data.go.kr/B553881/Parking_v1';
const kst = () => new Date(Date.now() + 9 * 3600e3).toISOString().replace('T', ' ').slice(0, 16) + ' KST';
const mask = s => String(s).replace(/serviceKey=[^&\s]+/g, 'serviceKey=***').replace(/:8088\/[^/]+\//, ':8088/***/');
const num = s => Number(String(s == null ? '' : s).replace(/[^\d]/g, ''));

async function getJson(url, ms = 45000) {
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), ms);
  try { const r = await fetch(url, { signal: ac.signal }); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); }
  finally { clearTimeout(to); }
}

(async () => {
  const base = readEnc(path.join(DIR, 'transfer_parking.json.enc'));
  const want = base.lots.filter(l => l.rt);
  const out = {};

  if (SEOUL_KEY && want.some(l => l.rt.src === 'seoul')) {
    const j = await getJson(`http://openapi.seoul.go.kr:8088/${encodeURIComponent(SEOUL_KEY)}/json/GetParkingInfo/1/1000/`);
    const byCode = new Map();
    for (const x of (j.GetParkingInfo && j.GetParkingInfo.row) || []) if (!byCode.has(x.PKLT_CD)) byCode.set(x.PKLT_CD, x);
    for (const l of want.filter(l => l.rt.src === 'seoul')) {
      const x = byCode.get(l.rt.key);
      if (!x || !/존재/.test(x.PRK_STTS_NM || '')) continue;
      const total = num(x.TPKCT), used = num(x.NOW_PRK_VHCL_CNT);
      out[l.id] = { total, used, avail: Math.max(0, total - used), t: x.NOW_PRK_VHCL_UPDT_TM || '' };
    }
  }

  if (DATAGO_KEY && want.some(l => l.rt.src === 'ts')) {
    const byId = new Map();
    for (let p = 1; p < 50; p++) {
      const j = await getJson(`${TS}/PrkRealtimeInfo_v1?serviceKey=${encodeURIComponent(DATAGO_KEY)}&pageNo=${p}&numOfRows=1000&format=2`);
      const rows = j.PrkRealtimeInfo || [];
      rows.forEach(r => byId.set(r.prk_center_id, r));
      if (rows.length < 1000) break;
    }
    for (const l of want.filter(l => l.rt.src === 'ts')) {
      const r = byId.get(l.rt.key);
      if (!r) continue;
      const total = num(r.pkfc_ParkingLots_total), avail = num(r.pkfc_Available_ParkingLots_total);
      out[l.id] = { total, avail, used: Math.max(0, total - avail), t: kst() };
    }
  }

  const n = Object.keys(out).length;
  if (want.length && n < want.length * 0.5) throw new Error(`실시간 응답 부족: ${n}/${want.length}`);   // 이상치 → 이전 파일 유지
  writeEnc(path.join(DIR, 'transfer_parking_rt.json.enc'), { generated: kst(), count: n, rt: out });
  console.log(`저장: 실시간 ${n}/${want.length}곳`);
})().catch(e => { console.error('수집 실패:', mask(e.message || e)); process.exit(1); });

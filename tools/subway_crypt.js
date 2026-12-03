// subway/ 결과 파일 암호화 공용 (AES-128-GCM, 형식: nonce12 | ciphertext | tag16 — data_pub과 동일).
// 키는 env SUBWAY_KEY(base64 16바이트). 요거트 콘텐츠 키와 별개의 전용 키다.
'use strict';
const fs = require('fs');
const crypto = require('crypto');
function key() {
  const k = Buffer.from((process.env.SUBWAY_KEY || '').trim(), 'base64');
  if (k.length !== 16) throw new Error('SUBWAY_KEY 미설정 또는 길이 오류');
  return k;
}
function enc(pt) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-128-gcm', key(), iv);
  return Buffer.concat([iv, c.update(pt), c.final(), c.getAuthTag()]);
}
function dec(buf) {
  const d = crypto.createDecipheriv('aes-128-gcm', key(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]);
}
const writeEnc = (file, obj) => fs.writeFileSync(file, enc(Buffer.from(JSON.stringify(obj))));
const readEnc = file => JSON.parse(dec(fs.readFileSync(file)).toString('utf8'));
module.exports = { enc, dec, writeEnc, readEnc };

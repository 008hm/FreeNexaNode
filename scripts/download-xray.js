'use strict';
// Fetch the official Xray-core release at build time and keep only what the node
// actually needs. Pinned version + SHA256 check from the release .dgst file.
//
//   XRAY_VERSION   override the pinned tag (e.g. v26.11.9)
//   XRAY_SKIP_GEO  set to 1 to skip geoip.dat / geosite.dat (~9 MB smaller image)
//
// No dependencies: plain https + zlib, so nothing to install.

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');

const VERSION = process.env.XRAY_VERSION || 'v26.11.9';
const ASSET = process.arch === 'arm64' ? 'Xray-linux-arm64-v8a.zip' : 'Xray-linux-64.zip';
const BASE = 'https://github.com/XTLS/Xray-core/releases/download/' + VERSION;
const BIN_DIR = path.join(__dirname, '..', 'xray');
const WANTED = process.env.XRAY_SKIP_GEO === '1' ? ['xray'] : ['xray', 'geoip.dat', 'geosite.dat'];

function get(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'FreeNexaNode' }, timeout: 60000 }, (res) => {
      const { statusCode, headers } = res;
      if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('too many redirects'));
        return resolve(get(headers.location, redirects - 1));
      }
      if (statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + statusCode + ' for ' + url));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy(new Error('timeout: ' + url)));
    req.on('error', reject);
  });
}

// Minimal ZIP reader: walks the central directory and inflates the entries we want.
function extractZip(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('invalid zip: no end of central directory');

  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = {};

  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('invalid zip: bad entry header');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);

    if (wanted.includes(name)) {
      const dataStart = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
      const raw = buf.subarray(dataStart, dataStart + compSize);
      out[name] = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function main() {
  const target = path.join(BIN_DIR, 'xray');
  if (fs.existsSync(target)) {
    console.log('[xray] already present, skip download');
    return;
  }

  console.log('[xray] downloading ' + VERSION + ' (' + ASSET + ')');
  const zip = await get(BASE + '/' + ASSET);

  const dgst = (await get(BASE + '/' + ASSET + '.dgst')).toString('utf8');
  const m = dgst.match(/SHA2-256=\s*([0-9a-fA-F]{64})/);
  if (!m) throw new Error('SHA2-256 not found in .dgst');
  const actual = crypto.createHash('sha256').update(zip).digest('hex');
  if (actual.toLowerCase() !== m[1].toLowerCase()) {
    throw new Error('sha256 mismatch: expected ' + m[1] + ', got ' + actual);
  }

  const files = extractZip(zip, WANTED);
  if (!files.xray) throw new Error('xray binary missing from archive');

  fs.mkdirSync(BIN_DIR, { recursive: true });
  let total = 0;
  for (const name of Object.keys(files)) {
    fs.writeFileSync(path.join(BIN_DIR, name), files[name]);
    total += files[name].length;
  }
  fs.chmodSync(target, 0o755);
  console.log('[xray] ready: ' + Object.keys(files).join(', ') + ' (' + (total / 1048576).toFixed(1) + ' MB)');
}

main().catch((err) => {
  console.error('[xray] download failed: ' + err.message);
  process.exit(1);
});

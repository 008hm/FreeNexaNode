// 构建阶段(postinstall)下载官方 Xray-core 到项目 xray/ 目录,随产物一起部署。
// 固定版本 + SHA256 校验;零依赖,只用 Node 内置模块。
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');

const XRAY_VERSION = 'v26.11.9';
const ASSET = process.arch === 'arm64' ? 'Xray-linux-arm64-v8a.zip' : 'Xray-linux-64.zip';
const BASE = `https://github.com/XTLS/Xray-core/releases/download/${XRAY_VERSION}`;
const BIN_DIR = path.join(__dirname, '..', 'xray');

function get(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'FreeNexaNode' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('too many redirects'));
        return resolve(get(res.headers.location, redirects - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

// 最小 zip 解压:只提取 xray 和 geo 数据文件
function extractZip(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('invalid zip');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('invalid zip entry');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    if (wanted.includes(name)) {
      const dataStart = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
      const comp = buf.subarray(dataStart, dataStart + compSize);
      out[name] = method === 8 ? zlib.inflateRawSync(comp) : Buffer.from(comp);
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function main() {
  if (fs.existsSync(path.join(BIN_DIR, 'xray'))) {
    console.log('[xray] already present, skip download');
    return;
  }
  console.log(`[xray] downloading Xray-core ${XRAY_VERSION} (${ASSET})...`);
  const zip = await get(`${BASE}/${ASSET}`);
  const dgst = (await get(`${BASE}/${ASSET}.dgst`)).toString('utf8');
  const m = dgst.match(/SHA2-256=\s*([0-9a-fA-F]{64})/);
  if (!m) throw new Error('checksum not found in dgst');
  const hash = crypto.createHash('sha256').update(zip).digest('hex');
  if (hash.toLowerCase() !== m[1].toLowerCase()) throw new Error('xray zip sha256 mismatch');
  const files = extractZip(zip, ['xray', 'geoip.dat', 'geosite.dat']);
  if (!files.xray) throw new Error('xray binary not found in zip');
  fs.mkdirSync(BIN_DIR, { recursive: true });
  for (const [name, data] of Object.entries(files)) {
    fs.writeFileSync(path.join(BIN_DIR, name), data);
  }
  fs.chmodSync(path.join(BIN_DIR, 'xray'), 0o755);
  console.log('[xray] ready');
}

main().catch((e) => {
  console.error('[xray] download failed:', e.message);
  process.exit(1);
});

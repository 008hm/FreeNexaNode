'use strict';
// FreeNexaNode v2 — lean VLESS node wrapper for NexaCloud.
//
// Design goals (vs upstream v1):
//   * one place that builds every response body, memoised per (host, isp, ipv6) and
//     pre-gzipped, so a subscription request costs no allocation at all;
//   * fail fast on a bad UUID, and restart Xray with capped exponential backoff
//     instead of the old unbounded loop;
//   * XHTTP inbound in `auto` mode (packet-up / stream-up / stream-one clients all work);
//   * `HOST` env pins the SNI written into the subscription;
//   * per-ISP preferred-IP lists plus IPv6 list, all overridable via env;
//   * unknown paths return 404 (a health probe must not see 200 for everything).

const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');

const UUID = (process.env.UUID || '').trim();
const PORT = Number(process.env.PORT || 3000);
const XRAY_BIN = process.env.XRAY_BIN || path.join(__dirname, 'xray', 'xray');
const HOST_ENV = (process.env.HOST || '').trim();

const XRAY_PORT = 10000;
const XHTTP_PORT = 10001;
const XHTTP_PATH = '/' + UUID + '-xhttp';
const WS_PATH = '/' + UUID;
const SUB_PATH = '/' + UUID + '/sub';
const NODES_PATH = '/' + UUID + '/nodes';
const INFO_PATH = '/' + UUID;
const EARLY_DATA = 2048;

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
if (!UUID_RE.test(UUID)) {
  console.error('UUID env var is missing or not a valid UUID. Add it in NexaCloud > Environment Variables (name: UUID).');
  process.exit(1);
}
if (!fs.existsSync(XRAY_BIN)) {
  console.error('[xray] binary not found at ' + XRAY_BIN);
  process.exit(1);
}

// ---------------------------------------------------------------- xray config

function writeConfig() {
  const config = {
    log: { loglevel: 'warning', error: '' },
    inbounds: [
      {
        listen: '127.0.0.1',
        port: XRAY_PORT,
        protocol: 'vless',
        settings: { clients: [{ id: UUID }], decryption: 'none' },
        streamSettings: {
          network: 'ws',
          wsSettings: { path: WS_PATH, maxEarlyData: EARLY_DATA, earlyDataHeaderName: 'Sec-WebSocket-Protocol' },
        },
        sniffing: { enabled: true, destOverride: ['http', 'tls'] },
      },
      {
        listen: '127.0.0.1',
        port: XHTTP_PORT,
        protocol: 'vless',
        settings: { clients: [{ id: UUID }], decryption: 'none' },
        streamSettings: { network: 'xhttp', xhttpSettings: { path: XHTTP_PATH, mode: 'auto' } },
        sniffing: { enabled: true, destOverride: ['http', 'tls'] },
      },
    ],
    outbounds: [{ protocol: 'freedom', tag: 'direct' }],
  };
  const file = path.join(os.tmpdir(), 'freenexanode-config.json');
  fs.writeFileSync(file, JSON.stringify(config));
  return file;
}

let xrayProc = null;
let backoff = 1000;
let stopping = false;

function startXray(configFile) {
  if (stopping) return;
  xrayProc = spawn(XRAY_BIN, ['run', '-c', configFile], {
    cwd: path.dirname(XRAY_BIN),
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  console.log('[xray] pid', xrayProc.pid);

  const settle = setTimeout(() => { backoff = 1000; }, 60 * 1000);
  let scheduled = false;

  const restart = (why) => {
    if (stopping || scheduled) return;
    scheduled = true;
    clearTimeout(settle);
    const delay = backoff;
    backoff = Math.min(backoff * 2, 30000);
    console.warn('[xray] ' + why + ', restart in ' + delay + 'ms');
    setTimeout(() => startXray(configFile), delay);
  };

  xrayProc.on('error', (err) => restart('spawn failed: ' + err.message));
  xrayProc.on('exit', (code, signal) => restart('exited code=' + code + ' signal=' + signal));
}

// ------------------------------------------------------------ preferred IPs
// *.nexaclouds.online is Cloudflare-proxied, so every node is really "CF in front
// of this container". Line-specific entry points matter more than raw CF IPs.
const YX_COMMON = [
  'cmcc.cloudflare.seeck.cn:443',
  'cloudflare.seeck.cn:443',
  'cf.090227.xyz:443',
  'cf.877774.xyz:443',
  'cdn.2020111.xyz:443',
  'www.visa.com.sg:443',
  'www.shopify.com:443',
  'www.udemy.com:443',
  '104.21.19.130:443', '172.67.186.102:443',
  '104.16.123.96:443', '104.17.209.21:443', '104.18.32.7:443',
  '104.19.45.10:443', '104.20.18.5:443', '104.24.112.9:443',
  '104.25.80.3:443', '104.26.10.8:443', '104.27.200.4:443',
  '172.64.155.209:443', '172.66.40.12:443',
  '162.159.38.1:443', '162.159.44.1:443',
];
const YX_CMCC = [
  'cmcc.cloudflare.seeck.cn:443',
  '104.16.123.96:443', '104.17.209.21:443', '104.18.32.7:443',
  '104.19.45.10:443', '104.20.18.5:443', '104.21.19.130:443',
  '172.64.155.209:443', '172.67.186.102:443',
  '162.159.38.1:443', '162.159.44.1:443',
];
const YX_CT = [
  'ctcc.cloudflare.seeck.cn:443',
  '104.16.123.96:443', '104.17.209.21:443', '104.18.32.7:443',
  '104.19.45.10:443', '104.20.18.5:443',
  '172.64.155.209:443', '172.66.40.12:443',
];
const YX_CU = [
  'cucc.cloudflare.seeck.cn:443',
  '104.24.112.9:443', '104.25.80.3:443', '104.26.10.8:443', '104.27.200.4:443',
  '172.64.155.209:443', '172.66.40.12:443',
];
const YX6_DEFAULT = ['2606:4700:3032::ac43:ba66', '2606:4700:3032::6815:1382'];

const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);

function pickYx(isp) {
  const explicit = list(process.env.YX);
  if (explicit.length) return explicit;
  const env = isp === 'cmcc' ? list(process.env.YX_CMCC) : isp === 'ct' ? list(process.env.YX_CT) : isp === 'cu' ? list(process.env.YX_CU) : [];
  if (env.length) return env;
  if (isp === 'cmcc') return YX_CMCC;
  if (isp === 'ct') return YX_CT;
  if (isp === 'cu') return YX_CU;
  return YX_COMMON;
}
function pickYx6() {
  const env = list(process.env.YX6);
  return env.length ? env : YX6_DEFAULT;
}

// Accepts 1.2.3.4, 1.2.3.4:8443, host.name, [2606:4700::1], [2606:4700::1]:443.
function parseHostPort(item, defPort) {
  const s = String(item).trim();
  const br = s.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (br) return { server: br[1], port: Number(br[2] || defPort) };
  if ((s.match(/:/g) || []).length >= 2) return { server: s, port: defPort };
  const m = s.match(/^([^:]+)(?::(\d+))?$/);
  return m ? { server: m[1], port: Number(m[2] || defPort) } : null;
}

// ------------------------------------------------------------------ payloads

function buildNodes(host, isp, ipv6) {
  const nodes = [
    { name: 'FreeNexaNode-XHTTP', server: host, port: 443, transport: 'xhttp' },
    { name: 'FreeNexaNode-WS(backup)', server: host, port: 443, transport: 'ws' },
  ];
  const seen = new Set(nodes.map((n) => n.server + ':' + n.port));

  const add = (server, port) => {
    if (!server) return;
    const key = server + ':' + port;
    if (seen.has(key)) return;
    seen.add(key);
    nodes.push({
      name: 'FreeNexaNode-Preferred' + String(nodes.length - 1).padStart(2, '0'),
      server,
      port,
      transport: 'xhttp',
    });
  };

  for (const item of pickYx(isp)) {
    const hp = parseHostPort(item, 443);
    if (hp) add(hp.server, hp.port);
  }
  if (ipv6) {
    const v6 = new Set(nodes.map((n) => n.server));
    for (const item of pickYx6()) {
      const hp = parseHostPort(item, 443);
      if (hp && !v6.has(hp.server)) { v6.add(hp.server); add(hp.server, hp.port); }
    }
  }
  return nodes;
}

function vlessLink(node, host) {
  const params = new URLSearchParams({
    encryption: 'none',
    security: 'tls',
    sni: host,
    fp: 'chrome',
    type: node.transport,
    host,
    path: node.transport === 'xhttp' ? XHTTP_PATH : WS_PATH + '?ed=' + EARLY_DATA,
    ...(node.transport === 'xhttp' ? { mode: 'auto' } : {}),
  });
  const server = net.isIPv6(node.server) ? '[' + node.server + ']' : node.server;
  return 'vless://' + UUID + '@' + server + ':' + node.port + '?' + params.toString() + '#' + encodeURIComponent(node.name);
}

function clashConfig(nodes, host) {
  const j = JSON.stringify;
  const proxies = nodes.map((n) => '  - ' + j({
    name: n.name,
    type: 'vless',
    server: n.server,
    port: n.port,
    uuid: UUID,
    udp: true,
    tls: true,
    servername: host,
    'client-fingerprint': 'chrome',
    network: n.transport,
    ...(n.transport === 'xhttp'
      ? { 'xhttp-opts': { path: XHTTP_PATH, host, mode: 'auto' } }
      : { 'ws-opts': { path: WS_PATH, headers: { Host: host }, 'max-early-data': EARLY_DATA, 'early-data-header-name': 'Sec-WebSocket-Protocol' } }),
  })).join('\n');
  const names = nodes.map((n) => j(n.name)).join(', ');
  return [
    'mixed-port: 7890',
    'allow-lan: false',
    'mode: rule',
    'log-level: warning',
    'ipv6: false',
    'dns:',
    '  enable: true',
    '  ipv6: false',
    '  enhanced-mode: fake-ip',
    '  fake-ip-range: 198.18.0.1/16',
    '  default-nameserver: [223.5.5.5, 119.29.29.29]',
    "  nameserver: ['https://223.5.5.5/dns-query', 'https://doh.pub/dns-query']",
    'proxies:',
    proxies,
    'proxy-groups:',
    '  - {name: Select, type: select, proxies: [Auto, ' + names + ']}',
    "  - {name: Auto, type: url-test, url: 'https://www.gstatic.com/generate_204', interval: 300, tolerance: 50, proxies: [" + names + ']}',
    'rules:',
    '  - GEOIP,LAN,DIRECT,no-resolve',
    '  - GEOSITE,cn,DIRECT',
    '  - GEOIP,CN,DIRECT',
    '  - MATCH,Select',
    '',
  ].join('\n');
}

// One cache entry per (host, isp, ipv6); every variant is pre-compressed.
const cache = new Map();
function variant(host, isp, ipv6) {
  const key = host + '|' + isp + '|' + (ipv6 ? '6' : '4');
  const hit = cache.get(key);
  if (hit) return hit;
  const nodes = buildNodes(host, isp, ipv6);
  const vless = Buffer.from(nodes.map((n) => vlessLink(n, host)).join('\n'));
  const clash = Buffer.from(clashConfig(nodes, host));
  const entry = {
    nodes,
    vless,
    vlessGzip: zlib.gzipSync(vless, { level: 9 }),
    clash,
    clashGzip: zlib.gzipSync(clash, { level: 9 }),
  };
  if (cache.size > 64) cache.clear();
  cache.set(key, entry);
  return entry;
}

const HOME_PAGE = Buffer.from(
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>山茶小站</title>' +
  '<style>body{font-family:system-ui,sans-serif;margin:0;background:#f7f3ec;color:#3d362c;display:grid;place-items:center;min-height:100vh}' +
  'main{max-width:560px;padding:40px 28px;text-align:center}h1{font-size:34px;margin:0 0 14px}p{line-height:1.9;color:#6b6152}</style></head>' +
  '<body><main><h1>山茶小站</h1><p>记录山里的茶、雨后的路,和一些慢慢来的日子。<br>站点建设中,敬请期待。</p></main></body></html>'
);

const SINGBOX_NOTE = Buffer.from(
  'sing-box does not support the XHTTP transport used by this node.\n' +
  'Use v2rayN / v2rayNG / Clash Verge / FlClash instead.\n'
);

function send(req, res, status, type, body, gzipBody) {
  const wantsGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const headers = { 'Content-Type': type, Vary: 'Accept-Encoding', 'X-Content-Type-Options': 'nosniff' };
  if (wantsGzip && gzipBody) {
    headers['Content-Encoding'] = 'gzip';
    res.writeHead(status, headers);
    res.end(gzipBody);
    return;
  }
  res.writeHead(status, headers);
  res.end(body);
}

// -------------------------------------------------------------------- server

function hostOf(req) {
  if (HOST_ENV) return HOST_ENV;
  const raw = req.headers.host || 'localhost';
  const m = raw.match(/^\[([^\]]+)\]/);
  return m ? m[1] : raw.split(':')[0] || 'localhost';
}

const server = http.createServer((req, res) => {
  const raw = req.url || '/';
  const q = raw.indexOf('?');
  const pathname = q === -1 ? raw : raw.slice(0, q);

  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    return res.end('ok');
  }

  if (pathname === SUB_PATH || pathname === NODES_PATH || pathname === INFO_PATH) {
    const qs = new URLSearchParams(q === -1 ? '' : raw.slice(q + 1));
    const host = hostOf(req);
    const isp = (qs.get('isp') || '').toLowerCase();
    const ipv6 = ['1', 'true', 'yes', 'on'].includes((qs.get('ipv6') || '').toLowerCase());
    const v = variant(host, isp, ipv6);

    if (pathname === NODES_PATH) {
      const text = v.nodes.map((n, i) => {
        const s = net.isIPv6(n.server) ? '[' + n.server + ']' : n.server;
        return String(i + 1).padStart(2, '0') + ' ' + n.name + '\t' + s + ':' + n.port + '\t' + n.transport;
      }).join('\n');
      const buf = Buffer.from(text);
      return send(req, res, 200, 'text/plain; charset=utf-8', buf, zlib.gzipSync(buf));
    }

    if (pathname === INFO_PATH) {
      const base = 'https://' + host + SUB_PATH;
      const text = [
        'FreeNexaNode subscription (paste into v2rayN / v2rayNG):',
        base, '',
        'Clash / mihomo:',
        base + '?target=clash', '',
        'China Mobile line:',
        base + '?isp=cmcc', '',
        'Mobile + IPv6 (usually fastest on 4G/5G):',
        base + '?isp=cmcc&ipv6=1', '',
        'Nodes: ' + v.nodes.length,
      ].join('\n');
      const buf = Buffer.from(text);
      return send(req, res, 200, 'text/plain; charset=utf-8', buf, zlib.gzipSync(buf));
    }

    const target = (qs.get('target') || '').toLowerCase();
    if (target === 'clash' || target === 'clashmeta' || target === 'mihomo' || target === 'stash') {
      return send(req, res, 200, 'text/yaml; charset=utf-8', v.clash, v.clashGzip);
    }
    if (target === 'singbox' || target === 'sing-box') {
      return send(req, res, 501, 'text/plain; charset=utf-8', SINGBOX_NOTE, zlib.gzipSync(SINGBOX_NOTE));
    }
    // v2ray/v2rayN expect the node list base64-encoded
    const b64 = Buffer.from(v.vless.toString('base64'));
    return send(req, res, 200, 'text/plain; charset=utf-8', b64, zlib.gzipSync(b64));
  }

  // XHTTP data plane: plain HTTP requests proxied to the local Xray inbound.
  if (pathname.startsWith(XHTTP_PATH)) {
    const upstream = http.request({
      host: '127.0.0.1',
      port: XHTTP_PORT,
      method: req.method,
      path: req.url,
      headers: Object.assign({}, req.headers, { host: req.headers.host }),
    }, (up) => {
      res.setHeader('X-Accel-Buffering', 'no');
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.setTimeout(0);
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Cache-Control': 'no-store' });
      res.end();
    });
    req.pipe(upstream);
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(HOME_PAGE);
  }

  res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
  res.end('not found');
});

// XHTTP packet-up downloads are long polls: do not let Node cut them at 5 min.
server.requestTimeout = 0;
server.headersTimeout = 60000;
server.keepAliveTimeout = 65000;

// WS data plane: raw HTTP upgrade forwarded to the local Xray ws inbound.
server.on('upgrade', (req, socket, head) => {
  const url = req.url || '';
  const q = url.indexOf('?');
  const pathname = q === -1 ? url : url.slice(0, q);
  if (pathname !== WS_PATH && pathname !== WS_PATH + '/') {
    socket.destroy();
    return;
  }
  socket.setNoDelay(true);
  const upstream = net.connect(XRAY_PORT, '127.0.0.1', () => {
    upstream.setNoDelay(true);
    const lines = [req.method + ' ' + req.url + ' HTTP/' + req.httpVersion];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines.push(req.rawHeaders[i] + ': ' + req.rawHeaders[i + 1]);
    }
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

server.listen(PORT, '0.0.0.0', () => console.log('[http] listening on ' + PORT));
startXray(writeConfig());

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    stopping = true;
    if (xrayProc) xrayProc.kill('SIGTERM');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

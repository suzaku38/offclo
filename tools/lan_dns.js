#!/usr/bin/env node
'use strict';
/*
 * Small DNS server for the LAN
 *
 * For devices whose hosts cannot be edited, such as phones, resolve the names used by the game (front.legend-clover.net etc.)
 * to this PC's address. Other names are forwarded as is to a normal DNS server.
 *
 * Usage (in this folder):  node tools/lan_dns.js [options]      (or tools\start_dns.bat)
 *   --ip A.B.C.D      address to answer for game names (default: this PC's LAN address, chosen automatically)
 *   --port N          port to listen on (default 53)
 *   --upstream A,B    DNS servers for other names (default 1.1.1.1,8.8.8.8)
 *   --names FILE      list of names to answer (default tools/android_hosts.txt. Only names are used from lines of the form "address name")
 *   --wildcard        point all *.legend-clover.net at this PC (including names not in the list)
 *   --verbose         show every query
 *
 * On the phone: in the Wi-Fi settings, set IP to "static" and put this PC's address as DNS 1 (leave DNS 2 empty).
 *           Turn "Private DNS" off.
 *
 * For safety, only answers queries from home-network addresses (192.168.x.x, 10.x.x.x, 172.16-31.x.x, etc.).
 */
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ---------- arguments ----------
const argv = process.argv.slice(2);
const opt = { ip: '', port: 53, upstream: ['1.1.1.1', '8.8.8.8'], names: path.join(__dirname, 'android_hosts.txt'), wildcard: false, verbose: false };
for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) { console.error('値がありません: ' + a); process.exit(2); } return argv[++i]; };
    if (a === '--ip') opt.ip = val();
    else if (a === '--port') opt.port = Number(val());
    else if (a === '--upstream') opt.upstream = val().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--names') opt.names = val();
    else if (a === '--wildcard') opt.wildcard = true;
    else if (a === '--verbose' || a === '-v') opt.verbose = true;
    else if (a === '--help' || a === '-h') {
        const src = fs.readFileSync(__filename, 'utf8');
        console.log(src.slice(src.indexOf('/*') + 2, src.indexOf('*/')).split('\n').map((l) => l.replace(/^ ?\* ?/, '')).join('\n').trim());
        process.exit(0);
    } else { console.error('不明なオプション: ' + a + '(--help で一覧を表示)'); process.exit(2); }
}
if (!Number.isInteger(opt.port) || opt.port < 1 || opt.port > 65535) { console.error('--port が正しくありません'); process.exit(2); }

// ---------- names to answer ----------
const DEFAULT_NAMES = ['front', 'misc', 'asset', 'pcr', 'pcg', 'master', 'notification'].map((n) => n + '.legend-clover.net');
function loadNames() {
    if (!fs.existsSync(opt.names)) return DEFAULT_NAMES;
    const names = fs.readFileSync(opt.names, 'utf8').split(/\r?\n/)
        .map((l) => l.replace(/#.*/, '').trim()).filter(Boolean)
        .map((l) => l.split(/\s+/)[1]).filter(Boolean).map((n) => n.toLowerCase());
    return names.length ? names : DEFAULT_NAMES;
}
const ours = new Set(loadNames());
const isOurs = (name) => ours.has(name) || (opt.wildcard && name.endsWith('.legend-clover.net'));

// ---------- this PC's address ----------
function candidates() {
    const out = [];
    for (const [ifname, list] of Object.entries(os.networkInterfaces())) {
        for (const a of list) {
            if (a.family !== 'IPv4' || a.internal) continue;
            if (/^169\.254\./.test(a.address)) continue;
            out.push({ ifname, address: a.address });
        }
    }
    return out;
}
const privateRank = (ip) => (/^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
const cands = candidates().sort((a, b) => privateRank(a.address) - privateRank(b.address));
const answerIp = opt.ip || (cands[0] && cands[0].address);
if (!answerIp || !/^\d+\.\d+\.\d+\.\d+$/.test(answerIp)) { console.error('このPCのLANのアドレスを、見つけられませんでした。--ip で指定してください。'); process.exit(1); }
const answerBytes = Buffer.from(answerIp.split('.').map(Number));

// ---------- allowed clients ----------
function allowedClient(addr) {
    const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(addr);
    if (!m) return false;
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

// ---------- DNS packets ----------
const T_A = 1, T_AAAA = 28;
function parseQuery(msg) {
    if (msg.length < 17) return null;
    const flags = msg.readUInt16BE(2);
    if ((flags & 0x8000) !== 0 || ((flags >> 11) & 0xf) !== 0) return null; // Standard queries only
    if (msg.readUInt16BE(4) !== 1) return null;
    let pos = 12;
    const labels = [];
    for (;;) {
        if (pos >= msg.length) return null;
        const len = msg[pos];
        if (len === 0) { pos++; break; }
        if ((len & 0xc0) !== 0 || pos + 1 + len > msg.length) return null;
        labels.push(msg.toString('latin1', pos + 1, pos + 1 + len));
        pos += 1 + len;
    }
    if (pos + 4 > msg.length) return null;
    return { id: msg.readUInt16BE(0), flags, name: labels.join('.').toLowerCase(), type: msg.readUInt16BE(pos), cls: msg.readUInt16BE(pos + 2), qend: pos + 4 };
}
function buildResponse(msg, q, withA) {
    const head = Buffer.alloc(12);
    head.writeUInt16BE(q.id, 0);
    head.writeUInt16BE(0x8000 | (q.flags & 0x0100) | 0x0080, 2); // Response, keep recursion desired, recursion available
    head.writeUInt16BE(1, 4);
    head.writeUInt16BE(withA ? 1 : 0, 6);
    const parts = [head, msg.slice(12, q.qend)];
    if (withA) {
        const ans = Buffer.alloc(16);
        ans.writeUInt16BE(0xc00c, 0); // Pointer to the question name
        ans.writeUInt16BE(T_A, 2);
        ans.writeUInt16BE(1, 4);
        ans.writeUInt32BE(60, 6);
        ans.writeUInt16BE(4, 10);
        answerBytes.copy(ans, 12);
        parts.push(ans);
    }
    return Buffer.concat(parts);
}
function servfail(msg, q) {
    const r = buildResponse(msg, q, false);
    r.writeUInt16BE(0x8000 | (q.flags & 0x0100) | 0x0080 | 2, 2); // SERVFAIL
    return r;
}

// ---------- upstream queries ----------
function forward(msg, cb) {
    let i = 0;
    const tryNext = () => {
        if (i >= opt.upstream.length) return cb(null);
        const server = opt.upstream[i++];
        const s = dgram.createSocket('udp4');
        let done = false;
        const finish = (res) => { if (done) return; done = true; clearTimeout(timer); try { s.close(); } catch (e) { /* already closed */ } res ? cb(res) : tryNext(); };
        const timer = setTimeout(() => finish(null), 2500);
        s.on('message', (res) => finish(res));
        s.on('error', () => finish(null));
        s.send(msg, 53, server, (err) => { if (err) finish(null); });
    };
    tryNext();
}

// ---------- server ----------
const stats = { ours: 0, forwarded: 0, failed: 0, refused: 0 };
const seenClients = new Set();
const server = dgram.createSocket('udp4');
server.on('message', (msg, rinfo) => {
    if (!allowedClient(rinfo.address)) { stats.refused++; if (opt.verbose) console.log(`拒否: ${rinfo.address}(家庭内のアドレスではありません)`); return; }
    const q = parseQuery(msg);
    if (!q) return;
    if (isOurs(q.name) && q.cls === 1) {
        stats.ours++;
        const key = rinfo.address;
        if (!seenClients.has(key)) { seenClients.add(key); console.log(`[${new Date().toLocaleTimeString('ja-JP', { hour12: false })}] 端末 ${key} が、${q.name} を問い合わせました → ${answerIp}`); }
        else if (opt.verbose) console.log(`  ${rinfo.address} ${q.name} ${q.type === T_AAAA ? 'AAAA' : 'A'} → ${q.type === T_A ? answerIp : '(なし)'}`);
        // Return this PC's address for A. Return "no data" for AAAA etc. so IPv4 is used
        server.send(buildResponse(msg, q, q.type === T_A), rinfo.port, rinfo.address);
        return;
    }
    forward(msg, (res) => {
        if (res) { stats.forwarded++; if (opt.verbose) console.log(`  ${rinfo.address} ${q.name} (上流)`); server.send(res, rinfo.port, rinfo.address); }
        else { stats.failed++; if (opt.verbose) console.log(`  ${rinfo.address} ${q.name} 上流から応答なし`); server.send(servfail(msg, q), rinfo.port, rinfo.address); }
    });
});
server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`ポート ${opt.port} は、すでに使われています。ほかのDNSサーバー(インターネット接続の共有など)が、動いていないか確認してください。`);
    else if (e.code === 'EACCES') console.error(`ポート ${opt.port} を使う権限がありません。管理者として実行するか、--port で別のポートを指定してください(スマホ側のDNSは、53番にしか、できません)。`);
    else console.error('DNS サーバーのエラー: ' + e.message);
    process.exit(1);
});
server.bind(opt.port, '0.0.0.0', () => {
    console.log(`LAN用DNSサーバーを、UDP ${opt.port} 番で起動しました`);
    console.log(`  ゲームの名前 ${ours.size} 件 → ${answerIp}${opt.wildcard ? '(*.legend-clover.net を、すべて含む)' : ''}`);
    console.log('    ' + [...ours].join('\n    '));
    console.log(`  ほかの名前は、上流 ${opt.upstream.join(', ')} に問い合わせます`);
    if (cands.length > 1 && !opt.ip) console.log(`  このPCのアドレスの候補: ${cands.map((c) => c.address + '(' + c.ifname + ')').join(', ')} → ${answerIp} を使っています(違う場合は --ip で指定)`);
    console.log('スマホ側: Wi-Fi の IP を「静的」にして、DNS 1 に ' + answerIp + ' を入れてください(DNS 2 は空、プライベートDNSはオフ)。止めるときは Ctrl+C。');
});
process.on('SIGINT', () => {
    console.log(`\n終了します(ゲームの名前 ${stats.ours} 回 / 上流へ ${stats.forwarded} 回 / 上流の失敗 ${stats.failed} 回 / 拒否 ${stats.refused} 回)`);
    server.close(() => process.exit(0));
});

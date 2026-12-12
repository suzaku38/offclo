#!/usr/bin/env node
'use strict';
/*
 * Create a dedicated certificate authority (CA) and a server certificate signed by it (output to ssl/)
 *
 * Why: trying to install a "self-signed server certificate" such as ssl/server.crt on Android as a CA certificate
 *            fails with "private key required". So a separate CA certificate (CA:TRUE) is created,
 *            and the server certificate is signed by that CA. Only the CA (ca.crt) needs to be installed on devices.
 *
 * Usage (in this folder):  node tools/make_cert.js [options]
 *   --ip A.B.C.D[,E.F.G.H]  this PC's address(es) to put in the server certificate (default: LAN address, added automatically.
 *                           Only private network addresses such as 192.168.x.x; the CA cannot sign others)
 *   --days N                server certificate validity in days (default 3650)
 *   --new-ca                recreate the CA too (device certificates must be reinstalled)
 *
 * Output: ssl/ca.crt        install on devices (PC, phone). No private key needed
 *       ssl/ca.key        the CA's private key. Do not give it to anyone (do not take it off the PC)
 *       ssl/server.crt, ssl/server.key   used by the server (old ones are moved to ssl/bak_<datetime>/)
 *
 * When the PC's address changes, run this again (the CA is reused, so nothing needs to be done on devices).
 * Restart the server afterwards. Requires: OpenSSL (command)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SSL = path.join(__dirname, '..', 'ssl');
const argv = process.argv.slice(2);
const opt = { ips: [], days: 3650, newCa: false };
for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ip') opt.ips = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--days') opt.days = Number(argv[++i]);
    else if (a === '--new-ca') opt.newCa = true;
    else if (a === '--help' || a === '-h') {
        const src = fs.readFileSync(__filename, 'utf8');
        console.log(src.slice(src.indexOf('/*') + 2, src.indexOf('*/')).split('\n').map((l) => l.replace(/^ ?\* ?/, '')).join('\n').trim());
        process.exit(0);
    } else { console.error('Unknown option: ' + a); process.exit(2); }
}
if (!Number.isInteger(opt.days) || opt.days < 1) { console.error('Invalid --days value'); process.exit(2); }

// ---------- find OpenSSL ----------
function findOpenssl() {
    const candidates = ['openssl', 'C:\\Program Files\\OpenSSL-Win64\\bin\\openssl.exe', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'];
    for (const c of candidates) {
        const r = spawnSync(c, ['version'], { encoding: 'utf8' });
        if (!r.error && r.status === 0) return c;
    }
    return null;
}
const openssl = findOpenssl();
if (!openssl) { console.error('OpenSSL was not found. Install Git for Windows or OpenSSL, or add openssl.exe to your PATH.'); process.exit(1); }
function run(args, label) {
    const r = spawnSync(openssl, args, { encoding: 'utf8', cwd: SSL });
    if (r.status !== 0) { console.error(`OpenSSL failed (${label}):\n${r.stderr || r.stdout}`); process.exit(1); }
    return r.stdout;
}

// ---------- addresses ----------
function lanIps() {
    const out = [];
    for (const list of Object.values(os.networkInterfaces())) for (const a of list) if (a.family === 'IPv4' && !a.internal && !/^169\.254\./.test(a.address)) out.push(a.address);
    return out;
}
const DNS_NAMES = [
    'legend-clover.net', '*.legend-clover.net',
    'front.legend-clover.net', 'misc.legend-clover.net', 'asset.legend-clover.net', 'pcr.legend-clover.net', 'pcg.legend-clover.net', 'master.legend-clover.net', 'notification.legend-clover.net',
    'test.net', 'osapi.dmm.com', 'www.dmm.com', 'play.games.dmm.com',
    'play.games.dmm.co.jp', 'artemis.games.dmm.co.jp', 'tracking.games.dmm.co.jp', 'hermes-play.games.dmm.co.jp'
];

// ---------- what the CA may sign (nameConstraints) ----------
// The CA can sign certificates only for the names above and for private network addresses.
// Even if ca.key leaks, it cannot be used to impersonate any other site.
// (A DNS entry also covers its subdomains, so names under one already listed are left out)
const PERMITTED_DNS = DNS_NAMES.filter((n) => !n.startsWith('*.') && !DNS_NAMES.some((m) => m !== n && !m.startsWith('*.') && n.endsWith('.' + m)));
const PERMITTED_IP = [ // [network, mask]: loopback, private networks, and 100.64.0.0/10 (shared address space, used by some VPNs)
    ['127.0.0.0', '255.0.0.0'], ['10.0.0.0', '255.0.0.0'], ['172.16.0.0', '255.240.0.0'], ['192.168.0.0', '255.255.0.0'], ['100.64.0.0', '255.192.0.0']
];
const NAME_CONSTRAINTS = 'critical,' + [
    ...PERMITTED_DNS.map((n) => 'permitted;DNS:' + n),
    ...PERMITTED_IP.map(([net, mask]) => `permitted;IP:${net}/${mask}`)
].join(',');
const ipNum = (ip) => ip.split('.').reduce((a, b) => a * 256 + Number(b), 0);
const permittedIp = (ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && PERMITTED_IP.some(([net, mask]) => ((ipNum(ip) & ipNum(mask)) >>> 0) === ipNum(net));

// Addresses outside the CA's range would make the whole server certificate invalid, so they are left out
const requestedIps = [...new Set(['127.0.0.1', ...(opt.ips.length ? opt.ips : lanIps())])];
const ips = requestedIps.filter(permittedIp);
const skippedIps = requestedIps.filter((ip) => !permittedIp(ip));
if (skippedIps.length) console.log('Not a private network address, so left out of the certificate: ' + skippedIps.join(', '));

fs.mkdirSync(SSL, { recursive: true });

// ---------- back up old files ----------
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const bak = path.join(SSL, 'bak_' + stamp);
function backup(names) {
    for (const n of names) {
        const p = path.join(SSL, n);
        if (fs.existsSync(p)) { fs.mkdirSync(bak, { recursive: true }); fs.copyFileSync(p, path.join(bak, n)); }
    }
}
const haveCa = fs.existsSync(path.join(SSL, 'ca.crt')) && fs.existsSync(path.join(SSL, 'ca.key'));
backup(['server.crt', 'server.key']);

// ---------- certificate authority ----------
if (!haveCa || opt.newCa) {
    backup(['ca.crt', 'ca.key', 'ca.srl']);
    run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '3650',
        '-keyout', 'ca.key', '-out', 'ca.crt',
        '-subj', '/C=JP/O=Local Dev/CN=Legend Clover Local CA',
        '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
        '-addext', 'subjectKeyIdentifier=hash', '-addext', 'nameConstraints=' + NAME_CONSTRAINTS], 'CA');
    console.log('Created a new CA: ssl/ca.crt (it can only sign the game\'s host names and private network addresses)');
} else {
    console.log('Reusing the existing CA: ssl/ca.crt (no need to install it again)');
    // A CA made by an older version of this tool can sign certificates for any site. Suggest recreating it
    const nc = spawnSync(openssl, ['x509', '-in', 'ca.crt', '-noout', '-ext', 'nameConstraints'], { encoding: 'utf8', cwd: SSL });
    if (nc.status === 0 && !/permitted/i.test(nc.stdout || '')) {
        console.log('  Note: this CA has no name constraints (it was made by an older version of this tool).');
        console.log('        Recreate it with --new-ca so that a leaked ca.key cannot be used to impersonate other websites (you must install the new ca.crt again).');
    }
}

// ---------- server certificate ----------
const san = [...DNS_NAMES.map((n) => 'DNS:' + n), ...ips.map((ip) => 'IP:' + ip)].join(',');
const ext = [
    'basicConstraints=critical,CA:FALSE',
    'keyUsage=critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    'subjectKeyIdentifier=hash',
    'authorityKeyIdentifier=keyid,issuer',
    'subjectAltName=' + san
].join('\n') + '\n';
fs.writeFileSync(path.join(SSL, 'server.ext'), ext);
run(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/C=JP/O=Local Dev/CN=legend-clover.net'], 'server key');
run(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', String(opt.days), '-sha256', '-extfile', 'server.ext', '-out', 'server.crt'], 'server cert');
fs.rmSync(path.join(SSL, 'server.csr'), { force: true });

// ---------- verification ----------
const v = spawnSync(openssl, ['verify', '-CAfile', 'ca.crt', 'server.crt'], { encoding: 'utf8', cwd: SSL });
console.log('Verify: ' + (v.stdout || v.stderr).trim());
const text = run(['x509', '-in', 'server.crt', '-noout', '-enddate', '-ext', 'subjectAltName'], 'inspect');
console.log(text.trim());
console.log(`\nAddresses in the server certificate: ${ips.join(', ')}`);
if (fs.existsSync(bak)) console.log('Old files were moved to: ' + path.relative(path.join(__dirname, '..'), bak));
// Next steps: the same order and wording as step 4 of README.md
const newCa = !haveCa || opt.newCa;
console.log('\nNext steps (same as step 4 of README.md):');
if (newCa) {
    console.log('  1. Make Windows trust your CA.');
    console.log('     Open PowerShell in the repository folder: in File Explorer, open the folder that contains server_start.bat,');
    console.log('     click the address bar, type powershell, and press Enter. Then run:');
    console.log('       Import-Certificate -FilePath .\\ssl\\ca.crt -CertStoreLocation Cert:\\CurrentUser\\Root');
    console.log('     Accept the security warning that appears.');
    console.log('     (Or double-click ssl\\ca.crt, choose \"Install Certificate...\", and place it in \"Trusted Root Certification Authorities\".)');
    console.log('  2. Close ALL browser windows and open the browser again.');
    console.log('  3. Start the server (server_start.bat). If it is already running, restart it.');
} else {
    console.log('  1. Your CA did not change, so you do not need to install ssl\\ca.crt again.');
    console.log('  2. Restart the server (server_start.bat).');
}
console.log('  Playing from a phone: install ssl/ca.crt on the phone as a CA certificate. Never copy ca.key to the phone.');
console.log('  Keep ssl/ca.key private. Never share it.');

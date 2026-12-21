// Android standalone build: serve the game's assets straight out of the app's own APK.
// The APK (set by the app in OFFCLO_APK) carries the whole asset tree uncompressed under assets/offclo/res/<platform>/,
// so a file is just a byte range of the APK and can be streamed without extracting anything.
// The APK is larger than 4GB, so the ZIP64 records are read as well.
const fs = require('fs');

const APK = process.env.OFFCLO_APK || '';
const PREFIX = 'assets/offclo/res/';
let index = null; // name under PREFIX -> { local header offset, size }

function u64(b, o) { return b.readUInt32LE(o) + b.readUInt32LE(o + 4) * 0x100000000; }

function readAt(fd, pos, len) {
    const b = Buffer.alloc(len);
    const n = fs.readSync(fd, b, 0, len, pos);
    return b.subarray(0, n);
}

function load() {
    if (index || !APK) return index;
    index = new Map();
    const fd = fs.openSync(APK, 'r');
    try {
        const size = fs.fstatSync(fd).size;
        const tailLen = Math.min(size, 65536 + 22);
        const tail = readAt(fd, size - tailLen, tailLen);
        const e = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
        if (e < 0) throw new Error('end of central directory not found');
        let cdOff = tail.readUInt32LE(e + 16), count = tail.readUInt16LE(e + 10);
        if (cdOff === 0xffffffff || count === 0xffff) {
            const loc = e - 20; // ZIP64 end of central directory locator
            if (loc < 0 || tail.readUInt32LE(loc) !== 0x07064b50) throw new Error('ZIP64 locator not found');
            const rec = readAt(fd, u64(tail, loc + 8), 56);
            if (rec.readUInt32LE(0) !== 0x06064b50) throw new Error('ZIP64 end record not found');
            count = u64(rec, 32); cdOff = u64(rec, 48);
        }
        const cdEnd = size - tailLen + e;
        const cd = readAt(fd, cdOff, cdEnd - cdOff);
        let p = 0;
        for (let i = 0; i < count && p + 46 <= cd.length; i++) {
            if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory entry');
            const method = cd.readUInt16LE(p + 10);
            let csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24), off = cd.readUInt32LE(p + 42);
            const nl = cd.readUInt16LE(p + 28), xl = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
            const name = cd.toString('utf8', p + 46, p + 46 + nl);
            // ZIP64 extra field: the values that did not fit (0xffffffff) follow in this order
            for (let x = p + 46 + nl; x + 4 <= p + 46 + nl + xl;) {
                const id = cd.readUInt16LE(x), len = cd.readUInt16LE(x + 2);
                if (id === 0x0001) {
                    let q = x + 4;
                    if (usize === 0xffffffff) { usize = u64(cd, q); q += 8; }
                    if (csize === 0xffffffff) { csize = u64(cd, q); q += 8; }
                    if (off === 0xffffffff) { off = u64(cd, q); q += 8; }
                }
                x += 4 + len;
            }
            if (method === 0 && name.startsWith(PREFIX) && !name.endsWith('/')) index.set(name.slice(PREFIX.length), { off, size: usize, data: -1 });
            p += 46 + nl + xl + cl;
        }
    } finally {
        fs.closeSync(fd);
    }
    console.log('APK assets:', index.size, 'files in', APK);
    return index;
}

// rel: '<platform>/<name>' (e.g. 'dgs/fileInfo'). Returns { start, end } (inclusive byte range of the APK) or null
function locate(rel) {
    let ix;
    try { ix = load(); } catch (e) { console.log('APK assets: cannot read', APK, e.message); index = new Map(); return null; }
    const ent = ix && ix.get(rel);
    if (!ent) return null;
    if (ent.data < 0) {
        const fd = fs.openSync(APK, 'r');
        try {
            const h = readAt(fd, ent.off, 30);
            if (h.readUInt32LE(0) !== 0x04034b50) return null;
            ent.data = ent.off + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
        } finally {
            fs.closeSync(fd);
        }
    }
    return { start: ent.data, end: ent.data + ent.size - 1, size: ent.size };
}

// Send the asset if the APK has it. Returns false when it does not (the caller falls back to the folders)
function send(res, platform, rel) {
    if (!APK) return false;
    const r = locate(platform + '/' + rel);
    if (!r) return false;
    res.set({ 'Content-Type': 'binary/octet-stream', 'Cache-Control': 'no-cache', 'Content-Length': String(r.size) });
    if (r.size === 0) { res.end(); return true; }
    fs.createReadStream(APK, { start: r.start, end: r.end }).on('error', () => res.destroy()).pipe(res);
    return true;
}

module.exports = { enabled: () => !!APK, locate, send };

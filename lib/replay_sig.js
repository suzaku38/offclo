// "Signature" for matching recorded responses (the request content reduced to a short string). The import tool and the server use the same function
const crypto = require('crypto');
const clean = (s) => String(s).replace(/[^A-Za-z0-9_=&.\-|#]/g, '_').slice(0, 200);
const isPrim = (v) => v === null || typeof v !== 'object';

// For exact matching: besides numeric/string fields, nested fields (arrays etc.) are included as short hashes
function sigOf(req) {
    if (!req || typeof req !== 'object' || Array.isArray(req)) return '';
    const keys = Object.keys(req).sort();
    const prim = keys.filter((k) => isPrim(req[k])).map((k) => `${k}=${req[k]}`).join('&');
    const nested = keys.filter((k) => !isPrim(req[k]));
    const h = nested.length ? '#' + crypto.createHash('md5').update(JSON.stringify(nested.map((k) => [k, req[k]]))).digest('hex').slice(0, 8) : '';
    return clean(prim) + h;
}

// Only ID-like fields (quest ID, battle ID, etc.). Second candidate when there is no exact match
function keySigOf(req) {
    if (!req || typeof req !== 'object' || Array.isArray(req)) return '';
    return clean(Object.keys(req).sort().filter((k) => isPrim(req[k]) && (/id$/i.test(k) || /^id/i.test(k) || k === 'RecoveryItemType')).map((k) => `${k}=${req[k]}`).join('&'));
}

module.exports = { sigOf, keySigOf };

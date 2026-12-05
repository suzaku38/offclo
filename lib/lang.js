// Language of text printed to the server console. Follows "language" in data/config.json ("en" = English, otherwise Japanese).
//   L('Japanese', 'English')  returns one of them according to the setting at call time (changes without restart when config.json is edited)
const config = require('./config');

const isEn = () => String(config.get('language') || 'ja') === 'en';
const L = (ja, en) => (isEn() ? en : ja);

module.exports = { L, isEn };

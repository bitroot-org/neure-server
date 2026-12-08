// One place for phone rules.
// users.country_code holds the dialling code without "+" (e.g. "91"); users.phone holds only the mobile number.
// Keep COUNTRY_LENGTHS in step with neure-prodesk/src/lib/phone.ts.
const COUNTRY_LENGTHS = {
  91: [10, 10], 1: [10, 10], 44: [10, 10], 971: [9, 9], 966: [9, 9], 65: [8, 8], 61: [9, 9], 64: [8, 10],
  49: [10, 11], 33: [9, 9], 31: [9, 9], 41: [9, 9], 353: [9, 9], 27: [9, 9], 60: [9, 10], 62: [9, 12],
  63: [10, 10], 94: [9, 9], 977: [10, 10], 880: [10, 10], 92: [10, 10],
};

const digits = (v) => String(v ?? '').replace(/\D/g, '');

// Checks and tidies what a form / file sent. Returns { ok, country_code, phone } or { ok:false, message }.
// An empty phone is fine: both values come back null.
// Without a country code (older screens, CSV files) it is worked out: 10 digits = India, 12 digits starting 91 = India.
const normalizePhone = ({ country_code, phone } = {}) => {
  let num = digits(phone);
  let cc = digits(country_code);
  if (!num) return { ok: true, country_code: null, phone: null };

  if (!cc) {
    if (num.length === 11 && num.startsWith('0')) num = num.slice(1);
    if (num.length === 10) cc = '91';
    else if (num.length === 12 && num.startsWith('91')) { cc = '91'; num = num.slice(2); }
    else return { ok: false, message: 'Please choose the country code for this phone number' };
  }

  const range = COUNTRY_LENGTHS[cc];
  if (range) {
    const [min, max] = range;
    // typed with the country code in front, or with the local leading 0
    if (num.length > max && num.startsWith(cc) && num.length - cc.length >= min) num = num.slice(cc.length);
    if (num.length > max && num.startsWith('0')) num = num.slice(1);
    if (num.length < min || num.length > max) {
      return { ok: false, message: `Mobile number for +${cc} must be ${min === max ? min : `${min} to ${max}`} digits` };
    }
  } else if (cc.length > 4 || num.length < 6 || num.length > 14) {
    return { ok: false, message: 'Enter a valid mobile number' };
  }
  return { ok: true, country_code: cc, phone: num };
};

// The number to give WhatsApp (MSG91): country code + mobile, digits only, no "+".
// Rows with no country code yet: a 10-digit number is Indian; anything longer already carries its code.
const waNumber = (country_code, phone) => {
  const num = digits(phone);
  if (!num) return null;
  const cc = digits(country_code);
  if (cc) return cc + num;
  return num.length === 10 ? `91${num}` : num;
};

module.exports = { COUNTRY_LENGTHS, normalizePhone, waNumber };

// For edit forms: what to write on an existing user. Returns { ok, set } where set = { phone, country_code } or {}.
// An unchanged number is left alone, so an old incomplete number never blocks saving the rest of the form.
const phoneUpdate = async (db, user_id, { phone, country_code }) => {
  if (phone === undefined) return { ok: true, set: {} };
  const [[cur]] = await db.query('SELECT phone, country_code FROM users WHERE user_id = ?', [user_id]);
  const sameNumber = digits(cur && cur.phone) === digits(phone);
  const sameCode = !digits(country_code) || digits(country_code) === digits(cur && cur.country_code);
  if (sameNumber && sameCode) return { ok: true, set: {} };
  const n = normalizePhone({ phone, country_code });
  return n.ok ? { ok: true, set: { phone: n.phone, country_code: n.country_code } } : n;
};

module.exports.phoneUpdate = phoneUpdate;

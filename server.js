import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STATIC_DIR = path.join(__dirname, 'static');

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const SECURE_ENV = process.env.DOIT_SECURE_COOKIE === '1';
const ADMIN_EMAIL = (process.env.DOIT_ADMIN_EMAIL || '').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.DOIT_ADMIN_BOOTSTRAP_PASSWORD || '';
const WITHDRAW_FEE_PERCENT = (process.env.DOIT_WITHDRAW_FEE_PERCENT || '2').trim();

const DEPOSIT_ADDRESS = 'TAB1oeEKDS5NATwFAaUrTioDU9djX7anyS';
const FX_URL = 'https://open.er-api.com/v6/latest/USD';
const CURRENCIES = ['USD', 'EUR', 'XOF', 'GBP', 'NGN', 'GHS', 'CAD', 'CNY', 'JPY'];
const DURATION_SECONDS = 30 * 86400;
const COMMISSIONS_BPS = [1500, 700, 500, 300, 200];
const MAX_CENTS = 10_000_000_000_000; // 10^13

const PLANS = [
  { name: 'Starter', min_xof: 25000, max_xof: 31000, rate: 40, rate_bps: 4000 },
  { name: 'Silver', min_xof: 50000, max_xof: 75000, rate: 45, rate_bps: 4500 },
  { name: 'Gold', min_xof: 100000, max_xof: 150000, rate: 50, rate_bps: 5000 },
  { name: 'Premium', min_xof: 200000, max_xof: 300000, rate: 55, rate_bps: 5500 },
];
const PLAN_MAP = new Map(PLANS.map((p) => [p.name, p]));

const ACCOUNT_RE = /^[a-z][a-z0-9:_-]{1,100}$/;
const KEY_RE = /^[A-Za-z0-9:_.-]{1,128}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

// ---------------------------------------------------------------------------
// In-memory store (migrated from PostgreSQL/SQLite schema)
// ---------------------------------------------------------------------------
const store = {
  nextUserId: 1,
  nextAuditId: 1,
  nextLedgerId: 1,
  nextNotificationId: 1,
  nextSupportId: 1,
  nextFinTxId: 1,
  nextFinPostingId: 1,
  nextReviewEventId: 1,

  users: [], // { id, first_name, last_name, phone, email, password_hash, referral_code, referred_by, display_currency, avatar_url, is_active, accrued_adjustment_cents, created_at }
  adminPrincipals: new Set(), // Set<userId>
  sessions: new Map(), // Map<tokenHash, { user_id, csrf, expires }>
  audit: [], // { id, user_id, action, created_at }
  ledger: [], // { id, user_id, kind, amount_usd_minor, amount_xof_minor, created_at, description }
  notifications: [], // { id, user_id, title, body, created_at, read_at }
  supportMessages: [], // { id, user_id, sender, message, created_at, read_at }

  finAccounts: new Map(), // Map<code, { code, kind, created_at }>
  finTransactions: [], // { id, idem_key, kind, digest, created_at }
  finPostings: [], // { id, transaction_id, account, amount }
  finWithdrawals: new Map(), // Map<id, { id, user_id, amount, status, created_at, updated_at, payout_txid }>
  finInvestments: new Map(), // Map<id, { id, user_id, amount, rate_bps, duration_seconds, starts_at, status, created_at }>
  finInvestmentUplines: [], // { investment_id, level, user_id, commission_bps }
  investmentTerms: new Map(), // Map<investment_id, { investment_id, user_id, request_key, plan, rate_xof_per_usd, rate_source, rate_time, created_at }>

  reviewRequests: new Map(), // Map<id, { id, kind, user_id, amount_usd_cents, deposit_txid, withdrawal_id, state, created_at, updated_at }>
  reviewWebMetadata: new Map(), // Map<request_id, { request_id, destination, declared_usdt, declared_currency, declared_amount }>
  withdrawalFeeSnapshot: new Map(), // Map<request_id, { request_id, rate_bps, fee_cents, net_cents }>
  manualSettlements: new Map(), // Map<request_id, { request_id, kind, txid, usd_cents, usdt, rate, source, actor, created_at }>
  reviewEvents: [], // { id, request_id, actor, action, reason, created_at }

  fxCache: null, // { rates, source_timestamp, fetched_at }
  fxLastAttempt: 0,
  fxLastFailed: false,
  rateLimits: new Map(), // Map<ip, number[]>
};

function nowIso() {
  return new Date().toISOString();
}

function nowEpoch() {
  return Math.floor(Date.now() / 1000);
}

function tokenHash(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function passHash(password, salt = null) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const digest = crypto
    .scryptSync(password, Buffer.from(s, 'hex'), 32, { N: 16384, r: 8, p: 1 })
    .toString('hex');
  return `scrypt$${s}$${digest}`;
}

function passCheck(password, stored) {
  try {
    const parts = String(stored).split('$');
    if (parts.length !== 3) return false;
    const candidate = passHash(password, parts[1]);
    return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(stored));
  } catch {
    return false;
  }
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function randomUrlSafe(byteLength) {
  return crypto.randomBytes(byteLength).toString('base64url');
}

// ---------------------------------------------------------------------------
// Financial & Validation Helpers
// ---------------------------------------------------------------------------
function roundHalfEven(num) {
  const floor = Math.floor(num);
  const diff = num - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

function parseCents(value) {
  if (typeof value !== 'string' || !/^\d{1,10}(?:\.\d{1,2})?$/.test(value)) {
    throw new Error('Montant USD invalide');
  }
  const [whole, frac = ''] = value.split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_CENTS) {
    throw new Error('montant en centimes invalide');
  }
  return cents;
}

function parseNonNegativeCents(value) {
  const str = typeof value === 'number' ? String(value) : String(value ?? '').trim();
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(str)) {
    throw new Error('Montant USD invalide');
  }
  const [whole, frac = ''] = str.split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > MAX_CENTS) {
    throw new Error('Montant USD invalide');
  }
  return cents;
}

function validKey(k) {
  if (typeof k !== 'string' || !KEY_RE.test(k)) {
    throw new Error('identifiant invalide');
  }
  return k;
}

function validText(value, maximum = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    throw new Error('texte invalide');
  }
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) < 32) throw new Error('texte invalide');
  }
  return value.trim();
}

function validTronAddress(s) {
  if (typeof s !== 'string' || s.length !== 34) return false;
  try {
    let n = 0n;
    for (const ch of s) {
      const idx = BASE58_ALPHABET.indexOf(ch);
      if (idx === -1) return false;
      n = n * 58n + BigInt(idx);
    }
    const bytes = [];
    while (n > 0n) {
      bytes.unshift(Number(n & 0xffn));
      n >>= 8n;
    }
    let leadingZeros = 0;
    for (const ch of s) {
      if (ch === '1') leadingZeros++;
      else break;
    }
    const full = Buffer.from([...Array(leadingZeros).fill(0), ...bytes]);
    if (full.length !== 25 || full[0] !== 65) return false;
    const h1 = crypto.createHash('sha256').update(full.subarray(0, 21)).digest();
    const h2 = crypto.createHash('sha256').update(h1).digest();
    return h2.subarray(0, 4).equals(full.subarray(21));
  } catch {
    return false;
  }
}

function feeBpsFromPercent(value) {
  if (typeof value !== 'string' || !/^\d{1,2}(?:\.\d{1,2})?$/.test(value)) {
    throw new Error('Frais non configurés ou invalides');
  }
  const pct = Number(value);
  if (!Number.isFinite(pct) || pct < 0 || pct >= 100) {
    throw new Error('Frais invalides');
  }
  return Math.round(pct * 100);
}

function withdrawQuote(usd, feePercent) {
  const amount = parseCents(usd);
  if (amount < 1000) throw new Error('Retrait minimum : 10 USD');
  const bps = feeBpsFromPercent(feePercent);
  const fee = roundHalfEven((amount * bps) / 10000);
  const net = amount - fee;
  if (net <= 0) throw new Error('Montant net insuffisant');
  return { gross_cents: amount, fee_bps: bps, fee_cents: fee, net_cents: net };
}

function amountAtBps(amount, bps) {
  return roundHalfEven((amount * bps) / 10000);
}

function ensureAccount(code, kind = 'controlled') {
  if (!ACCOUNT_RE.test(code)) throw new Error('compte invalide');
  const existing = store.finAccounts.get(code);
  if (!existing) {
    store.finAccounts.set(code, { code, kind, created_at: nowIso() });
  } else if (existing.kind !== kind) {
    throw new Error('type de compte différent');
  }
}

function setupUserAccounts(uid) {
  for (const k of ['available', 'invested', 'reserved']) {
    ensureAccount(`user:${uid}:${k}`, 'controlled');
  }
}

function setupSystemAccounts() {
  ensureAccount('external:custody', 'external');
  ensureAccount('external:operator', 'external');
  ensureAccount('external:payout', 'external');
  ensureAccount('platform:profit_reserve', 'controlled');
}

function getAccountBalance(code) {
  let total = 0;
  for (const p of store.finPostings) {
    if (p.account === code) total += p.amount;
  }
  return total;
}

function postLedgerTx(key, kind, lines) {
  validKey(key);
  validKey(kind);
  if (
    lines.length < 2 ||
    lines.some(
      ([, n]) => typeof n !== 'number' || !Number.isSafeInteger(n) || n === 0 || Math.abs(n) > MAX_CENTS
    )
  ) {
    throw new Error('écritures invalides');
  }
  if (lines.reduce((acc, [, n]) => acc + n, 0) !== 0) {
    throw new Error('écritures déséquilibrées');
  }
  const uniqueAccounts = new Set(lines.map(([a]) => a));
  if (uniqueAccounts.size !== lines.length) {
    throw new Error('comptes répétés');
  }
  const sortedLines = [...lines].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify([kind, sortedLines]))
    .digest('hex');
  const prior = store.finTransactions.find((t) => t.idem_key === key);
  if (prior) {
    if (prior.digest !== digest) {
      throw new Error('clé déjà utilisée pour une autre opération');
    }
    return { id: prior.id, created: false };
  }
  for (const [name, amount] of lines) {
    const acct = store.finAccounts.get(name);
    if (!acct) throw new Error('compte introuvable');
    if (acct.kind === 'controlled' && getAccountBalance(name) + amount < 0) {
      throw new Error('fonds insuffisants');
    }
  }
  const tid = store.nextFinTxId++;
  store.finTransactions.push({ id: tid, idem_key: key, kind, digest, created_at: nowIso() });
  for (const [account, amount] of lines) {
    store.finPostings.push({ id: store.nextFinPostingId++, transaction_id: tid, account, amount });
  }
  return { id: tid, created: true };
}

function snapshotBalances(uid) {
  return {
    available: getAccountBalance(`user:${uid}:available`),
    invested: getAccountBalance(`user:${uid}:invested`),
    reserved: getAccountBalance(`user:${uid}:reserved`),
  };
}

function listInvestmentsForUser(uid, at = null) {
  const epoch = at === null ? nowEpoch() : at;
  const rows = [...store.finInvestments.values()]
    .filter((i) => i.user_id === uid)
    .sort((a, b) => (b.starts_at !== a.starts_at ? b.starts_at - a.starts_at : b.id.localeCompare(a.id)));

  return rows.map((r) => {
    const terms = store.investmentTerms.get(r.id);
    const elapsed = Math.max(0, Math.min(r.duration_seconds, epoch - r.starts_at));
    const days = Math.floor(elapsed / 86400);
    const profit = amountAtBps(r.amount, r.rate_bps);
    const capital = roundHalfEven((r.amount * elapsed) / r.duration_seconds);
    const accrual = roundHalfEven((profit * elapsed) / r.duration_seconds);
    const status = r.status === 'settled' ? 'settled' : days >= 30 ? 'matured_awaiting_funding' : 'active';
    return {
      id: r.id,
      plan: terms.plan,
      amount_cents: r.amount,
      rate_bps: r.rate_bps,
      start: r.starts_at,
      maturity: r.starts_at + r.duration_seconds,
      days,
      capital_accrued_cents: capital,
      profit_theoretical_cents: profit,
      profit_accrued_cents: accrual,
      total_accrued_cents: capital + accrual,
      status,
      rate_xof_per_usd: terms.rate_xof_per_usd,
      rate_time: terms.rate_time,
      rate_source: terms.rate_source,
    };
  });
}

function fundedCommissions(uid) {
  let sum = 0;
  for (const p of store.finPostings) {
    if (p.account !== `user:${uid}:available` || p.amount <= 0) continue;
    const tx = store.finTransactions.find((t) => t.id === p.transaction_id);
    if (!tx || tx.kind !== 'mature_profit' || !tx.idem_key.startsWith('mature-profit:')) continue;
    const iid = tx.idem_key.slice('mature-profit:'.length);
    const inv = store.finInvestments.get(iid);
    if (inv && inv.user_id !== uid) {
      sum += p.amount;
    }
  }
  return sum;
}

function userDashboardData(user) {
  const bal = snapshotBalances(user.id);
  const inv = listInvestmentsForUser(user.id);
  const baseAccruedCents = inv
    .filter((x) => x.status !== 'settled')
    .reduce((acc, x) => acc + x.total_accrued_cents, 0);
  const baseProfitAccruedCents = inv
    .filter((x) => x.status !== 'settled')
    .reduce((acc, x) => acc + x.profit_accrued_cents, 0);
  const adj = user.accrued_adjustment_cents || 0;
  const accruedCents = Math.max(0, baseAccruedCents + adj);
  const profitAccruedCents = Math.max(0, baseProfitAccruedCents + adj);
  const entries = store.ledger
    .filter((e) => e.user_id === user.id)
    .slice(-30)
    .reverse();

  return {
    available_usd: bal.available / 100,
    invested_usd: bal.invested / 100,
    accrued_usd: accruedCents / 100,
    profit_accrued_usd: profitAccruedCents / 100,
    commissions_usd: fundedCommissions(user.id) / 100,
    bonus_xof: 5000,
    bonus_usd: null,
    reserved_usd: bal.reserved / 100,
    entries,
    investments: inv,
    payments_enabled: false,
  };
}

function settleInvestment(iid, at) {
  validKey(iid);
  const inv = store.finInvestments.get(iid);
  if (!inv) throw new Error('investissement introuvable');
  if (inv.status === 'settled') return false;
  if (at < inv.starts_at + inv.duration_seconds) throw new Error('investissement non arrivé à échéance');

  const uplines = store.finInvestmentUplines
    .filter((u) => u.investment_id === iid)
    .sort((a, b) => a.level - b.level);
  const profit = amountAtBps(inv.amount, inv.rate_bps);
  const commissions = uplines.map((u) => [u.user_id, amountAtBps(profit, u.commission_bps)]);
  const total = profit + commissions.reduce((acc, [, n]) => acc + n, 0);
  if (total > MAX_CENTS) throw new Error('montant excessif');

  const uid = inv.user_id;
  postLedgerTx(`mature-capital:${iid}`, 'mature_capital', [
    [`user:${uid}:invested`, -inv.amount],
    [`user:${uid}:available`, inv.amount],
  ]);
  if (total > 0) {
    const lines = [['platform:profit_reserve', -total]];
    if (profit > 0) lines.push([`user:${uid}:available`, profit]);
    for (const [u, n] of commissions) {
      if (n > 0) lines.push([`user:${u}:available`, n]);
    }
    postLedgerTx(`mature-profit:${iid}`, 'mature_profit', lines);
  }
  inv.status = 'settled';
  return true;
}

function settleDue(at = null, limit = 100) {
  const epoch = at === null ? nowEpoch() : at;
  const due = [...store.finInvestments.values()]
    .filter((i) => i.status === 'active' && i.starts_at + i.duration_seconds <= epoch)
    .slice(0, limit);
  let completed = 0;
  let awaitingFunding = 0;
  for (const inv of due) {
    try {
      if (settleInvestment(inv.id, epoch)) completed++;
    } catch (err) {
      if (err.message === 'fonds insuffisants') awaitingFunding++;
      else console.error('Erreur échéance:', err);
    }
  }
  return { completed, awaiting_funding: awaitingFunding };
}

// ---------------------------------------------------------------------------
// FX Conversion
// ---------------------------------------------------------------------------
async function convertCurrency(amountRaw, fromCurrency, toCurrency) {
  if (!CURRENCIES.includes(fromCurrency) || !CURRENCIES.includes(toCurrency)) {
    throw Object.assign(new Error('Devise non prise en charge.'), { statusCode: 400 });
  }
  const value = Number(amountRaw);
  if (
    typeof amountRaw !== 'string' ||
    !amountRaw.trim() ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1_000_000_000
  ) {
    throw Object.assign(new Error('Montant invalide.'), { statusCode: 400 });
  }

  const nowSec = nowEpoch();
  const nowMono = performance.now() / 1000;
  let degraded = store.fxLastFailed;

  if (
    (!store.fxCache || nowSec - store.fxCache.fetched_at >= 3600) &&
    nowMono - store.fxLastAttempt >= 60
  ) {
    store.fxLastAttempt = nowMono;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(FX_URL, {
        headers: { 'User-Agent': 'DO-IT/1.0' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      const payload = await res.json();
      if (payload?.result !== 'success' || payload?.base_code !== 'USD') {
        throw new Error('Réponse de taux invalide');
      }
      const checked = {};
      for (const cur of CURRENCIES) {
        const rate = Number(payload.rates?.[cur]);
        if (!Number.isFinite(rate) || rate <= 0 || rate > 10_000_000_000) {
          throw new Error('Taux invalide');
        }
        checked[cur] = String(payload.rates[cur]);
      }
      if (Number(checked.USD) !== 1) throw new Error('Base invalide');
      const stamp = String(payload.time_last_update_utc || '');
      if (!stamp || stamp.length > 100) throw new Error('Horodatage invalide');

      store.fxCache = {
        rates: checked,
        source_timestamp: stamp,
        fetched_at: nowEpoch(),
      };
      store.fxLastFailed = false;
      degraded = false;
    } catch {
      store.fxLastFailed = true;
      degraded = true;
    }
  }

  if (!store.fxCache) {
    throw Object.assign(new Error('Source de taux indisponible. Réessayez plus tard.'), {
      statusCode: 503,
    });
  }

  const rate = Number(store.fxCache.rates[toCurrency]) / Number(store.fxCache.rates[fromCurrency]);
  const result = (roundHalfEven(value * rate * 100) / 100).toFixed(2);
  const roundedRate = rate.toFixed(8);

  return {
    amount: String(amountRaw).trim(),
    from: fromCurrency,
    to: toCurrency,
    result,
    rate: roundedRate,
    source: 'ExchangeRate-API',
    source_time: store.fxCache.source_timestamp,
    retrieved_at: new Date(store.fxCache.fetched_at * 1000).toISOString(),
    stale: degraded || nowEpoch() - store.fxCache.fetched_at >= 86400,
    note: 'Conversion indicative uniquement, sans transaction.',
  };
}

// ---------------------------------------------------------------------------
// Bootstrap Admin (env-configured)
// ---------------------------------------------------------------------------
function bootstrapAdmin() {
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) return;
  if (ADMIN_PASSWORD.length < 12) {
    throw new Error('Mot de passe administrateur trop court.');
  }
  const existing = store.users.find((u) => u.email === ADMIN_EMAIL);
  if (existing) {
    if (!store.adminPrincipals.has(existing.id)) {
      throw new Error('Adresse administrateur déjà utilisée par un compte non administrateur.');
    }
    return;
  }
  const uid = store.nextUserId++;
  store.users.push({
    id: uid,
    first_name: 'Admin',
    last_name: 'DO IT',
    phone: 'non renseigné',
    email: ADMIN_EMAIL,
    password_hash: passHash(ADMIN_PASSWORD),
    referral_code: randomUrlSafe(9),
    referred_by: null,
    display_currency: 'USD',
    avatar_url: null,
    is_active: true,
    accrued_adjustment_cents: 0,
    created_at: nowIso(),
  });
  store.adminPrincipals.add(uid);
  setupUserAccounts(uid);
}

bootstrapAdmin();
setupSystemAccounts();

// ---------------------------------------------------------------------------
// Express App & Middleware
// ---------------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data: https:; connect-src 'self'; base-uri 'none'; form-action 'self'"
  );
  next();
});

app.use(express.json({ limit: '8kb' }));
app.use((err, req, res, next) => {
  if (err) return res.status(400).json({ error: 'Données invalides.' });
  next();
});

function allowIp(key) {
  const t = performance.now() / 1000;
  const arr = (store.rateLimits.get(key) || []).filter((x) => t - x < 300);
  arr.push(t);
  store.rateLimits.set(key, arr);
  if (store.rateLimits.size > 10000) {
    for (const [k, v] of store.rateLimits.entries()) {
      if (!v.length || t - v[v.length - 1] > 300) store.rateLimits.delete(k);
    }
  }
  return arr.length <= 25;
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function getSession(req) {
  const cookies = parseCookies(req.headers.cookie);
  const raw = cookies.doit_session;
  if (!raw) return null;
  const rec = store.sessions.get(tokenHash(raw));
  if (!rec || rec.expires <= nowEpoch()) return null;
  const user = store.users.find((u) => u.id === rec.user_id);
  if (!user || !user.is_active) return null;
  return { user, csrf: rec.csrf };
}

function isAdminUser(user) {
  return Boolean(ADMIN_EMAIL && user.email.toLowerCase() === ADMIN_EMAIL && store.adminPrincipals.has(user.id));
}

function cookieHeader(req, raw, maxAge) {
  const isHttps = SECURE_ENV || req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    `doit_session=${raw}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAge}`,
    isHttps ? 'SameSite=None; Secure' : 'SameSite=Lax',
  ];
  return parts.join('; ');
}

function createSessionCookie(req, uid) {
  const now = nowEpoch();
  for (const [k, v] of store.sessions.entries()) {
    if (v.expires < now) store.sessions.delete(k);
  }
  const raw = randomUrlSafe(32);
  const csrf = randomUrlSafe(24);
  store.sessions.set(tokenHash(raw), { user_id: uid, csrf, expires: now + 43200 });
  return cookieHeader(req, raw, 43200);
}

function requireAuth(req, res, next) {
  const sess = getSession(req);
  if (!sess) return res.status(401).json({ error: 'Connectez-vous pour continuer.' });
  req.session = sess;
  next();
}

function requireCsrf(req, res, next) {
  const hdr = req.headers['x-csrf-token'];
  if (!req.session || typeof hdr !== 'string' || !safeEqual(hdr, req.session.csrf)) {
    return res.status(403).json({ error: 'Session invalide. Rechargez la page.' });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!isAdminUser(req.session.user)) {
    return res.status(403).json({ error: 'Accès administrateur non autorisé.' });
  }
  next();
}

function listRequestsForUser(uid) {
  return [...store.reviewRequests.values()]
    .filter((r) => r.user_id === uid)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 100)
    .map(formatRequestRow);
}

function listRequestsForAdmin() {
  return [...store.reviewRequests.values()]
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 100)
    .map(formatRequestRow);
}

function formatRequestRow(r) {
  const meta = store.reviewWebMetadata.get(r.id);
  const setl = store.manualSettlements.get(r.id);
  const fee = store.withdrawalFeeSnapshot.get(r.id);
  const state = setl ? (r.kind === 'deposit' ? 'credited_test' : 'paid_test') : r.state;
  return {
    id: r.id,
    kind: r.kind,
    user_id: r.user_id,
    amount_usd_cents: r.amount_usd_cents,
    deposit_txid: r.deposit_txid,
    state,
    created_at: r.created_at,
    updated_at: r.updated_at,
    destination: meta?.destination ?? null,
    declared_usdt: meta?.declared_usdt ?? null,
    declared_currency: meta?.declared_currency ?? null,
    declared_amount: meta?.declared_amount ?? null,
    credited_usd_cents: setl?.usd_cents ?? null,
    settlement_txid: setl?.txid ?? null,
    fee_bps: fee?.rate_bps ?? null,
    fee_cents: fee?.fee_cents ?? null,
    net_cents: fee?.net_cents ?? null,
  };
}

function addNotification(uid, title, body) {
  store.notifications.push({
    id: store.nextNotificationId++,
    user_id: uid,
    title,
    body,
    created_at: nowIso(),
    read_at: null,
  });
}

function addAudit(uid, action) {
  store.audit.push({
    id: store.nextAuditId++,
    user_id: uid,
    action,
    created_at: nowIso(),
  });
}

function addReviewEvent(requestId, actor, action, reason) {
  store.reviewEvents.push({
    id: store.nextReviewEventId++,
    request_id: requestId,
    actor,
    action,
    reason,
    created_at: nowIso(),
  });
}

function creditDeposit(requestId, actor, reason, usdt, usdPerUsdt, source) {
  validKey(requestId);
  actor = validText(actor, 80);
  reason = validText(reason, 500);
  source = validText(source, 200);
  if (typeof usdt !== 'string' || !/^\d{1,9}(?:\.\d{1,6})?$/.test(usdt)) {
    throw new Error('Montant USDT invalide');
  }
  if (typeof usdPerUsdt !== 'string' || !/^\d{1,4}(?:\.\d{1,8})?$/.test(usdPerUsdt)) {
    throw new Error('Taux invalide');
  }
  const u = Number(usdt);
  const r = Number(usdPerUsdt);
  if (!(u > 0 && r >= 0.000001 && r <= 1000)) {
    throw new Error('Montant ou taux invalide');
  }
  const amount = roundHalfEven(u * r * 100);
  if (amount <= 0 || amount > MAX_CENTS) throw new Error('montant en centimes invalide');

  const row = store.reviewRequests.get(requestId);
  if (!row || row.kind !== 'deposit') throw new Error('Dépôt introuvable');
  if (row.state !== 'approved_verification_required') {
    throw new Error('Approbation administrative préalable requise');
  }
  const existing = store.manualSettlements.get(requestId);
  if (existing) {
    if (existing.usd_cents !== amount || existing.usdt !== usdt || existing.rate !== usdPerUsdt) {
      throw new Error('Dépôt déjà crédité avec d’autres valeurs');
    }
    return false;
  }

  for (const s of store.manualSettlements.values()) {
    if (s.kind === 'deposit' && s.txid === row.deposit_txid) {
      throw new Error('TXID déjà réglé');
    }
  }

  setupSystemAccounts();
  setupUserAccounts(row.user_id);
  postLedgerTx(`deposit:${row.deposit_txid}`, 'deposit', [
    ['external:custody', -amount],
    [`user:${row.user_id}:available`, amount],
  ]);

  const t = nowIso();
  store.manualSettlements.set(requestId, {
    request_id: requestId,
    kind: 'deposit',
    txid: row.deposit_txid,
    usd_cents: amount,
    usdt,
    rate: usdPerUsdt,
    source,
    actor,
    created_at: t,
  });
  addReviewEvent(requestId, actor, 'credit_manual', reason);
  return true;
}

function completeWithdrawal(requestId, actor, reason, txid) {
  validKey(requestId);
  actor = validText(actor, 80);
  reason = validText(reason, 500);
  if (typeof txid !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txid)) {
    throw new Error('TXID de paiement invalide');
  }
  txid = txid.toLowerCase();

  const row = store.reviewRequests.get(requestId);
  if (!row || row.kind !== 'withdrawal' || row.state !== 'approved_payment_pending') {
    throw new Error('Retrait approuvé requis');
  }
  const done = store.manualSettlements.get(requestId);
  if (done) {
    if (done.txid !== txid) throw new Error('Retrait déjà finalisé avec un autre TXID');
    return false;
  }
  for (const s of store.manualSettlements.values()) {
    if (s.kind === 'withdrawal' && s.txid === txid) {
      throw new Error('TXID déjà utilisé');
    }
  }
  const wd = store.finWithdrawals.get(row.withdrawal_id);
  if (!wd || wd.status !== 'reserved') throw new Error('Réservation introuvable');

  const feeInfo = store.withdrawalFeeSnapshot.get(requestId);
  let fee = 0;
  let net = wd.amount;
  if (feeInfo) {
    fee = feeInfo.fee_cents;
    net = feeInfo.net_cents;
    if (fee + net !== wd.amount || fee < 0 || net <= 0) throw new Error('Frais incohérents');
  }

  setupSystemAccounts();
  const lines = [
    [`user:${wd.user_id}:reserved`, -wd.amount],
    ['external:payout', net],
  ];
  if (fee > 0) {
    ensureAccount('platform:withdrawal_fees', 'controlled');
    lines.push(['platform:withdrawal_fees', fee]);
  }
  postLedgerTx(`withdraw-paid:${wd.id}`, 'withdraw_paid', lines);
  const t = nowIso();
  wd.status = 'paid';
  wd.updated_at = t;
  wd.payout_txid = txid;

  store.manualSettlements.set(requestId, {
    request_id: requestId,
    kind: 'withdrawal',
    txid,
    usd_cents: wd.amount,
    usdt: null,
    rate: null,
    source: null,
    actor,
    created_at: t,
  });
  addReviewEvent(requestId, actor, 'payment_manual', reason);
  return true;
}

function decideRequest(requestId, decision, actor, reason) {
  validKey(requestId);
  validText(actor, 80);
  reason = validText(reason, 500);
  if (decision !== 'approve' && decision !== 'reject') throw new Error('décision invalide');

  const row = store.reviewRequests.get(requestId);
  if (!row) throw new Error('demande introuvable');
  if (row.state !== 'pending') throw new Error('demande déjà traitée');

  let newState;
  if (row.kind === 'deposit') {
    newState = decision === 'approve' ? 'approved_verification_required' : 'rejected';
  } else if (decision === 'approve') {
    const wd = store.finWithdrawals.get(row.withdrawal_id);
    if (!wd || wd.status !== 'reserved') throw new Error('réservation introuvable');
    newState = 'approved_payment_pending';
  } else {
    const wd = store.finWithdrawals.get(row.withdrawal_id);
    if (!wd || wd.status !== 'reserved') throw new Error('réservation introuvable');
    postLedgerTx(`withdraw-reject:${row.withdrawal_id}`, 'withdraw_reject', [
      [`user:${wd.user_id}:reserved`, -wd.amount],
      [`user:${wd.user_id}:available`, wd.amount],
    ]);
    wd.status = 'rejected';
    wd.updated_at = nowIso();
    newState = 'rejected';
  }

  const now = nowIso();
  row.state = newState;
  row.updated_at = now;
  addReviewEvent(requestId, actor, decision, reason);
  return newState;
}

// ---------------------------------------------------------------------------
// API Routes (GET)
// ---------------------------------------------------------------------------
app.get('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ status: 'ok', manual_operations: 'enabled' });
});

app.get('/api/plans', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    plans: PLANS.map(({ name, min_xof, max_xof, rate }) => ({ name, min_xof, max_xof, rate })),
    note: 'Rendements théoriques non garantis. Seuils XOF convertis en USD au taux publié lors de l’activation.',
  });
});

app.get('/api/investments', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ investments: listInvestmentsForUser(req.session.user.id) });
});

app.get('/api/manual/config', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  let feeBps = null;
  try {
    feeBps = feeBpsFromPercent(WITHDRAW_FEE_PERCENT);
  } catch {
    feeBps = null;
  }
  const sess = getSession(req);
  const admin = Boolean(sess && isAdminUser(sess.user));
  res.json({
    enabled: true,
    is_admin: admin,
    deposit_address: DEPOSIT_ADDRESS,
    network: 'USDT TRC20',
    fee_bps: feeBps,
    minimum_withdrawal_cents: 1000,
    notice: 'Traitement manuel : chaque dépôt et retrait est contrôlé par l’administrateur.',
  });
});

app.get('/api/manual/requests', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ requests: listRequestsForUser(req.session.user.id) });
});

app.get('/api/convert', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const result = await convertCurrency(
      String(req.query.amount || ''),
      String(req.query.from || ''),
      String(req.query.to || '')
    );
    res.json(result);
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

app.get('/api/notifications', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rows = store.notifications
    .filter((n) => n.user_id === req.session.user.id)
    .slice(-100)
    .reverse()
    .map(({ id, title, body, created_at, read_at }) => ({ id, title, body, created_at, read_at }));
  res.json({ notifications: rows, unread: rows.filter((r) => !r.read_at).length });
});

app.get('/api/support', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rows = store.supportMessages
    .filter((m) => m.user_id === req.session.user.id)
    .slice(-100)
    .map(({ id, sender, message, created_at }) => ({ id, sender, message, created_at }));
  res.json({ messages: rows });
});

app.get('/api/calendar', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rows = listInvestmentsForUser(req.session.user.id);
  res.json({
    events: rows.map((x) => ({
      id: x.id,
      title: x.plan,
      maturity: new Date(x.maturity * 1000).toISOString(),
      status: x.status,
    })),
  });
});

app.get('/api/me', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const u = req.session.user;
  res.json({
    user: {
      id: u.id,
      first_name: u.first_name,
      last_name: u.last_name,
      email: u.email,
      phone: u.phone,
      referral_code: u.referral_code,
      display_currency: u.display_currency,
      avatar_url: u.avatar_url,
      is_active: u.is_active ? 1 : 0,
      csrf: req.session.csrf,
      is_admin: isAdminUser(u),
    },
  });
});

app.get('/api/dashboard', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(userDashboardData(req.session.user));
});

app.get('/api/referrals', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const u = req.session.user;
  const members = [];
  let frontier = [u.id];
  for (let depth = 1; depth <= 5 && frontier.length && members.length < 1000; depth++) {
    const next = [];
    const children = store.users
      .filter((x) => frontier.includes(x.referred_by))
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    for (const child of children) {
      if (members.length >= 1000) break;
      members.push({
        first_name: child.first_name,
        last_initial: `${child.last_name.slice(0, 1)}.`,
        created_at: child.created_at,
        depth,
      });
      next.push(child.id);
    }
    frontier = next;
  }
  res.json({
    code: u.referral_code,
    members,
    truncated: members.length === 1000,
    commission_rates: [15, 7, 5, 3, 2],
    commission_credited_usd: fundedCommissions(u.id) / 100,
  });
});

// ---------------------------------------------------------------------------
// Admin GET Routes
// ---------------------------------------------------------------------------
app.get('/api/admin', requireAuth, requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    users: store.users.length,
    test_bonuses: store.ledger.filter((e) => e.kind === 'bonus_test').length,
    payments_enabled: false,
    note: 'Tableau de contrôle limité en lecture seule, sans fonctions financières.',
  });
});

app.get('/api/admin/dashboard', requireAuth, requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const allReqs = [...store.reviewRequests.values()];
  res.json({
    users: store.users.length,
    active_users: store.users.filter((u) => u.is_active).length,
    deposits: allReqs.filter((r) => r.kind === 'deposit').length,
    withdrawals: allReqs.filter((r) => r.kind === 'withdrawal').length,
    pending_requests: allReqs.filter((r) => r.state === 'pending').length,
    active_investments: [...store.finInvestments.values()].filter((i) => i.status === 'active').length,
  });
});

app.get('/api/admin/support', requireAuth, requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rows = store.supportMessages
    .filter((m) => m.sender === 'client')
    .slice(-200)
    .reverse()
    .map((m) => {
      const u = store.users.find((x) => x.id === m.user_id);
      return {
        id: m.id,
        user_id: m.user_id,
        first_name: u?.first_name || '',
        last_name: u?.last_name || '',
        email: u?.email || '',
        message: m.message,
        created_at: m.created_at,
      };
    });
  res.json({ messages: rows });
});

app.get('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const q = String(req.query.q || '').trim().slice(0, 100).toLowerCase();
  const matched = store.users
    .filter(
      (u) =>
        !q ||
        u.email.toLowerCase().includes(q) ||
        String(u.id) === q ||
        u.first_name.toLowerCase().includes(q) ||
        u.last_name.toLowerCase().includes(q)
    )
    .slice(-100)
    .reverse()
    .map((u) => {
      const dash = userDashboardData(u);
      return {
        id: u.id,
        first_name: u.first_name,
        last_name: u.last_name,
        email: u.email,
        phone: u.phone,
        is_active: u.is_active ? 1 : 0,
        created_at: u.created_at,
        available_usd: dash.available_usd,
        invested_usd: dash.invested_usd,
        reserved_usd: dash.reserved_usd,
        accrued_usd: dash.accrued_usd,
        total_balance_usd: Number((dash.available_usd + dash.invested_usd + dash.reserved_usd).toFixed(2)),
      };
    });
  res.json({ users: matched });
});

app.get('/api/admin/user-ledger', requireAuth, requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const uidStr = String(req.query.user_id || '');
  if (!/^\d+$/.test(uidStr)) {
    return res.status(400).json({ error: 'Identifiant client invalide.' });
  }
  const uid = Number(uidStr);
  const user = store.users.find((u) => u.id === uid);
  if (!user) return res.status(404).json({ error: 'Client introuvable.' });

  const entries = store.ledger.filter((e) => e.user_id === uid).slice(-200).reverse();
  const reqIds = new Set(
    [...store.reviewRequests.values()].filter((r) => r.user_id === uid).map((r) => r.id)
  );
  const audit = store.reviewEvents
    .filter((e) => reqIds.has(e.request_id))
    .slice(-200)
    .reverse()
    .map((e) => ({
      request_id: e.request_id,
      kind: store.reviewRequests.get(e.request_id)?.kind || '',
      actor: e.actor,
      action: e.action,
      reason: e.reason,
      created_at: e.created_at,
    }));

  const txMap = new Map(store.finTransactions.map((t) => [t.id, t]));
  const finance_entries = store.finPostings
    .filter((p) => p.account.startsWith(`user:${uid}:`))
    .slice(-300)
    .reverse()
    .map((p) => {
      const tx = txMap.get(p.transaction_id);
      return {
        kind: tx?.kind || '',
        idem_key: tx?.idem_key || '',
        created_at: tx?.created_at || '',
        account: p.account,
        amount: p.amount,
      };
    });

  const dash = userDashboardData(user);
  res.json({
    user: {
      id: user.id,
      first_name: user.first_name,
      last_name: user.last_name,
      email: user.email,
      available_usd: dash.available_usd,
      accrued_usd: dash.accrued_usd,
      invested_usd: dash.invested_usd,
    },
    entries,
    audit,
    finance_entries,
  });
});

app.get('/api/admin/export', requireAuth, requireAdmin, (req, res) => {
  const csvEsc = (v) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [
    ['id', 'user_id', 'type', 'montant_usd_centimes', 'montant_xof_centimes', 'date', 'description'],
    ...store.ledger
      .slice(-10000)
      .reverse()
      .map((r) => [r.id, r.user_id, r.kind, r.amount_usd_minor ?? '', r.amount_xof_minor ?? '', r.created_at, r.description]),
    ['FINANCE_LEDGER', 'transaction_id', 'kind', 'account', 'amount_usd_cents', 'created_at', 'idempotency_key'],
    ...store.finPostings
      .slice(-50000)
      .reverse()
      .map((p) => {
        const tx = store.finTransactions.find((t) => t.id === p.transaction_id);
        return ['FINANCE_LEDGER', tx?.id ?? '', tx?.kind ?? '', p.account, p.amount, tx?.created_at ?? '', tx?.idem_key ?? ''];
      }),
    ['ADMIN_AUDIT', 'request_id', 'kind', 'actor', 'action', 'reason', 'created_at'],
    ...store.reviewEvents
      .slice(-50000)
      .reverse()
      .map((e) => [
        'ADMIN_AUDIT',
        e.request_id,
        store.reviewRequests.get(e.request_id)?.kind ?? '',
        e.actor,
        e.action,
        e.reason,
        e.created_at,
      ]),
  ];
  const csv = '\ufeff' + lines.map((row) => row.map(csvEsc).join(',')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="do-it-operations.csv"');
  res.setHeader('Cache-Control', 'no-store');
  res.send(csv);
});

// ---------------------------------------------------------------------------
// API Routes (POST)
// ---------------------------------------------------------------------------
app.post('/api/register', (req, res) => {
  if (!allowIp(req.ip || 'unknown')) {
    return res.status(429).json({ error: 'Trop de tentatives. Réessayez plus tard.' });
  }
  const data = req.body || {};
  const first = String(data.first_name || '').trim();
  const last = String(data.last_name || '').trim();
  const phone = String(data.phone || '').trim();
  const email = String(data.email || '').trim().toLowerCase();
  const pw = data.password;
  const ref = String(data.referral || '').trim();

  if (ADMIN_EMAIL && email === ADMIN_EMAIL) {
    return res.status(409).json({ error: 'Cet e-mail est déjà utilisé.' });
  }
  if (
    !(
      first.length >= 1 &&
      first.length <= 80 &&
      last.length >= 1 &&
      last.length <= 80 &&
      phone.length >= 5 &&
      phone.length <= 30 &&
      EMAIL_RE.test(email) &&
      typeof pw === 'string' &&
      pw.length >= 12 &&
      pw.length <= 256
    )
  ) {
    return res.status(400).json({
      error: 'Vérifiez les champs. Le mot de passe doit contenir au moins 12 caractères.',
    });
  }
  if (store.users.some((u) => u.email === email)) {
    return res.status(409).json({ error: 'Cet e-mail est déjà utilisé.' });
  }

  let parent = null;
  if (ref) {
    parent = store.users.find((u) => u.referral_code === ref) || null;
    if (!parent) return res.status(400).json({ error: 'Code de parrainage invalide.' });
  }

  const uid = store.nextUserId++;
  store.users.push({
    id: uid,
    first_name: first,
    last_name: last,
    phone,
    email,
    password_hash: passHash(pw),
    referral_code: randomUrlSafe(9),
    referred_by: parent ? parent.id : null,
    display_currency: 'USD',
    avatar_url: null,
    is_active: true,
    accrued_adjustment_cents: 0,
    created_at: nowIso(),
  });
  setupUserAccounts(uid);

  store.ledger.push({
    id: store.nextLedgerId++,
    user_id: uid,
    kind: 'bonus_test',
    amount_usd_minor: null,
    amount_xof_minor: 500000,
    created_at: nowIso(),
    description: 'Bonus de test non retirable, conversion USD en attente de source de taux fiable.',
  });
  addAudit(uid, 'register');
  addNotification(
    uid,
    'Bienvenue sur DO IT',
    'Votre espace personnel est créé. Consultez vos informations et les conditions des services.'
  );

  res.setHeader('Set-Cookie', createSessionCookie(req, uid));
  res.status(201).json({ ok: true });
});

app.post('/api/login', (req, res) => {
  if (!allowIp(req.ip || 'unknown')) {
    return res.status(429).json({ error: 'Trop de tentatives. Réessayez plus tard.' });
  }
  const data = req.body || {};
  const email = String(data.email || '').trim().toLowerCase();
  const pw = data.password;
  if (typeof pw !== 'string' || pw.length > 256) {
    return res.status(400).json({ error: 'Identifiants invalides.' });
  }
  const user = store.users.find((u) => u.email === email);
  if (!user || !passCheck(pw, user.password_hash) || !user.is_active) {
    if (!user) passCheck(pw, `scrypt$${'00'.repeat(16)}$${'00'.repeat(32)}`);
    return res.status(401).json({ error: 'Identifiants invalides.' });
  }
  addAudit(user.id, 'login');
  res.setHeader('Set-Cookie', createSessionCookie(req, user.id));
  res.json({ ok: true });
});

app.post('/api/logout', requireAuth, requireCsrf, (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.doit_session) {
    store.sessions.delete(tokenHash(cookies.doit_session));
  }
  res.setHeader('Set-Cookie', cookieHeader(req, '', 0));
  res.json({ ok: true });
});

app.post('/api/profile', requireAuth, requireCsrf, (req, res) => {
  const data = req.body || {};
  const first = String(data.first_name || '').trim();
  const last = String(data.last_name || '').trim();
  const phone = String(data.phone || '').trim();
  const avatar = String(data.avatar_url || '').trim();
  if (
    !(
      first.length >= 1 &&
      first.length <= 80 &&
      last.length >= 1 &&
      last.length <= 80 &&
      phone.length >= 5 &&
      phone.length <= 30
    )
  ) {
    return res.status(400).json({ error: 'Vérifiez le prénom, le nom et le téléphone.' });
  }
  if (avatar && (avatar.length > 500 || !/^https:\/\/[^\s]+$/.test(avatar))) {
    return res.status(400).json({ error: 'Photo : utilisez une URL HTTPS valide.' });
  }
  const u = req.session.user;
  u.first_name = first;
  u.last_name = last;
  u.phone = phone;
  u.avatar_url = avatar || null;
  res.json({ ok: true });
});

app.post('/api/preferences', requireAuth, requireCsrf, (req, res) => {
  const currency = req.body?.currency;
  if (!CURRENCIES.includes(currency)) {
    return res.status(400).json({ error: 'Devise non prise en charge.' });
  }
  req.session.user.display_currency = currency;
  res.json({ ok: true });
});

app.post('/api/notifications/read', requireAuth, requireCsrf, (req, res) => {
  const nid = req.body?.id;
  const now = nowIso();
  for (const n of store.notifications) {
    if (n.user_id !== req.session.user.id || n.read_at) continue;
    if (nid === 'all' || n.id === nid) n.read_at = now;
  }
  res.json({ ok: true });
});

app.post('/api/support', requireAuth, requireCsrf, (req, res) => {
  const msg = String(req.body?.message || '').trim();
  if (msg.length < 2 || msg.length > 2000) {
    return res.status(400).json({ error: 'Le message doit contenir entre 2 et 2 000 caractères.' });
  }
  store.supportMessages.push({
    id: store.nextSupportId++,
    user_id: req.session.user.id,
    sender: 'client',
    message: msg,
    created_at: nowIso(),
    read_at: null,
  });
  res.status(201).json({ ok: true });
});

app.post('/api/invest', requireAuth, requireCsrf, async (req, res) => {
  const data = req.body || {};
  try {
    if (typeof data.plan !== 'string' || !PLAN_MAP.has(data.plan)) {
      throw new Error('Plan invalide');
    }
    const plan = PLAN_MAP.get(data.plan);
    const amountCents = parseCents(data.usd);
    const key = validKey(data.request_key);

    let quote;
    try {
      quote = await convertCurrency('1', 'USD', 'XOF');
    } catch {
      return res.status(503).json({ error: 'Taux de change indisponible. Réessayez plus tard.' });
    }
    if (quote.stale) {
      throw new Error('Taux de change indisponible ou périmé');
    }
    const fx = Number(quote.rate);
    const xof = (amountCents * fx) / 100;
    if (!Number.isFinite(fx) || fx <= 0 || xof < plan.min_xof || xof > plan.max_xof) {
      throw new Error('Montant hors de la plage du plan au taux indiqué');
    }

    const uid = req.session.user.id;
    const iid =
      'i-' +
      crypto.createHash('sha256').update(`${uid}:${key}`).digest('hex').slice(0, 40);

    for (const [existingId, terms] of store.investmentTerms.entries()) {
      if (terms.user_id === uid && terms.request_key === key) {
        const inv = store.finInvestments.get(existingId);
        if (inv.amount !== amountCents || terms.plan !== plan.name) {
          throw new Error('Identifiant de demande déjà utilisé');
        }
        return res.status(200).json({ id: existingId, created: false });
      }
    }

    const ancestors = [];
    const seen = new Set([uid]);
    let current = req.session.user.referred_by;
    while (current !== null && ancestors.length < 5) {
      if (seen.has(current)) throw new Error('Cycle de parrainage détecté');
      seen.add(current);
      const parent = store.users.find((u) => u.id === current);
      if (!parent) throw new Error('Parrain inexistant');
      ancestors.push(current);
      current = parent.referred_by;
    }

    setupSystemAccounts();
    setupUserAccounts(uid);
    postLedgerTx(`invest:${iid}`, 'invest', [
      [`user:${uid}:available`, -amountCents],
      [`user:${uid}:invested`, amountCents],
    ]);

    const t = nowIso();
    const epoch = nowEpoch();
    store.finInvestments.set(iid, {
      id: iid,
      user_id: uid,
      amount: amountCents,
      rate_bps: plan.rate_bps,
      duration_seconds: DURATION_SECONDS,
      starts_at: epoch,
      status: 'active',
      created_at: t,
    });
    store.investmentTerms.set(iid, {
      investment_id: iid,
      user_id: uid,
      request_key: key,
      plan: plan.name,
      rate_xof_per_usd: String(quote.rate),
      rate_source: quote.source,
      rate_time: quote.source_time,
      created_at: t,
    });
    ancestors.forEach((parentId, idx) => {
      setupUserAccounts(parentId);
      store.finInvestmentUplines.push({
        investment_id: iid,
        level: idx + 1,
        user_id: parentId,
        commission_bps: COMMISSIONS_BPS[idx],
      });
    });

    res.status(201).json({ id: iid, created: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Manual User Requests
app.post('/api/manual/deposit', requireAuth, requireCsrf, async (req, res) => {
  if (!allowIp(`manual:${req.ip || 'unknown'}`)) {
    return res.status(429).json({ error: 'Trop de tentatives. Réessayez plus tard.' });
  }
  const data = req.body || {};
  try {
    let usd = data.usd;
    let usdt = data.usdt;
    let currency = null;
    let declaredAmount = null;
    if (data.currency === 'USD' || data.currency === 'XOF') {
      currency = data.currency;
      declaredAmount = String(data.amount ?? '');
      const converted = await convertCurrency(declaredAmount, currency, 'USD');
      if (converted.stale) {
        return res.status(503).json({ error: 'Taux de change trop ancien. Réessayez plus tard.' });
      }
      usd = converted.result;
      usdt = usd;
    }
    const amountCents = parseCents(usd);
    if (typeof usdt !== 'string' || !/^\d{1,12}(?:\.\d{1,6})?$/.test(usdt) || Number(usdt) <= 0) {
      throw new Error('Montant USDT invalide');
    }
    const txid = String(data.txid || '').toLowerCase();
    if (!HEX64_RE.test(txid)) {
      throw new Error('TXID invalide (64 caractères hexadécimaux requis)');
    }
    for (const existing of store.reviewRequests.values()) {
      if (existing.deposit_txid === txid) throw new Error('TXID déjà utilisé');
    }

    const rid = 'd-' + crypto.randomBytes(16).toString('hex');
    const t = nowIso();
    store.reviewRequests.set(rid, {
      id: rid,
      kind: 'deposit',
      user_id: req.session.user.id,
      amount_usd_cents: amountCents,
      deposit_txid: txid,
      withdrawal_id: null,
      state: 'pending',
      created_at: t,
      updated_at: t,
    });
    store.reviewWebMetadata.set(rid, {
      request_id: rid,
      destination: DEPOSIT_ADDRESS,
      declared_usdt: usdt,
      declared_currency: currency,
      declared_amount: declaredAmount || usd,
    });
    addReviewEvent(rid, `user:${req.session.user.id}`, 'created', 'Déclaration utilisateur non vérifiée');
    addNotification(
      req.session.user.id,
      'Dépôt enregistré',
      'Votre demande de dépôt a été enregistrée et attend son traitement.'
    );
    res.status(201).json({
      id: rid,
      state: 'pending',
      notice: 'Déclaration reçue. Le crédit nécessite une décision de l’administrateur.',
    });
  } catch (err) {
    if (err.statusCode === 503) return res.status(503).json({ error: err.message });
    res.status(400).json({ error: 'Demande invalide, déjà utilisée ou solde disponible insuffisant.' });
  }
});

app.post('/api/manual/withdraw-quote', requireAuth, requireCsrf, (req, res) => {
  if (!allowIp(`manual:${req.ip || 'unknown'}`)) {
    return res.status(429).json({ error: 'Trop de tentatives. Réessayez plus tard.' });
  }
  try {
    res.json(withdrawQuote(req.body?.usd, WITHDRAW_FEE_PERCENT));
  } catch {
    res.status(400).json({ error: 'Demande invalide, déjà utilisée ou solde disponible insuffisant.' });
  }
});

app.post('/api/manual/withdraw', requireAuth, requireCsrf, (req, res) => {
  if (!allowIp(`manual:${req.ip || 'unknown'}`)) {
    return res.status(429).json({ error: 'Trop de tentatives. Réessayez plus tard.' });
  }
  const data = req.body || {};
  try {
    const uid = req.session.user.id;
    const amountCents = parseCents(data.usd);
    if (!validTronAddress(data.address)) throw new Error('Adresse TRON invalide');
    const q = withdrawQuote(data.usd, WITHDRAW_FEE_PERCENT);
    if (
      typeof data.accepted_fee_bps === 'boolean' ||
      typeof data.accepted_fee_cents === 'boolean' ||
      data.accepted_fee_bps !== q.fee_bps ||
      data.accepted_fee_cents !== q.fee_cents
    ) {
      throw new Error('Frais modifiés : veuillez vérifier à nouveau');
    }
    const rid = 'r-' + crypto.randomBytes(16).toString('hex');
    const wid = 'w-' + crypto.randomBytes(16).toString('hex');

    setupSystemAccounts();
    setupUserAccounts(uid);
    postLedgerTx(`withdraw-reserve:${wid}`, 'withdraw_reserve', [
      [`user:${uid}:available`, -amountCents],
      [`user:${uid}:reserved`, amountCents],
    ]);

    const t = nowIso();
    store.finWithdrawals.set(wid, {
      id: wid,
      user_id: uid,
      amount: amountCents,
      status: 'reserved',
      created_at: t,
      updated_at: t,
      payout_txid: null,
    });
    store.reviewRequests.set(rid, {
      id: rid,
      kind: 'withdrawal',
      user_id: uid,
      amount_usd_cents: amountCents,
      deposit_txid: null,
      withdrawal_id: wid,
      state: 'pending',
      created_at: t,
      updated_at: t,
    });
    store.reviewWebMetadata.set(rid, {
      request_id: rid,
      destination: data.address,
      declared_usdt: null,
      declared_currency: null,
      declared_amount: null,
    });
    store.withdrawalFeeSnapshot.set(rid, {
      request_id: rid,
      rate_bps: q.fee_bps,
      fee_cents: q.fee_cents,
      net_cents: q.net_cents,
    });
    addReviewEvent(rid, `user:${uid}`, 'created', 'Demande réservée');
    addNotification(
      uid,
      'Retrait enregistré',
      'Votre demande de retrait a été enregistrée et attend son traitement.'
    );

    res.status(201).json({
      id: rid,
      state: 'pending',
      notice: 'Demande reçue. Le paiement sera effectué manuellement par l’administrateur.',
    });
  } catch {
    res.status(400).json({ error: 'Demande invalide, déjà utilisée ou solde disponible insuffisant.' });
  }
});

// ---------------------------------------------------------------------------
// Admin POST Routes
// ---------------------------------------------------------------------------
app.post('/api/manual/admin/list', requireAuth, requireAdmin, requireCsrf, (req, res) => {
  res.json({ requests: listRequestsForAdmin() });
});

app.post('/api/manual/admin/decide', requireAuth, requireAdmin, requireCsrf, (req, res) => {
  const actor = `admin:${req.session.user.id}`;
  const { id: requestId, decision } = req.body || {};
  try {
    const existing = store.reviewRequests.get(requestId);
    const meta = existing ? store.reviewWebMetadata.get(requestId) : null;
    let state = decideRequest(
      requestId,
      decision,
      actor,
      decision === 'approve'
        ? 'TXID et montant vérifiés par l’administrateur'
        : 'Demande rejetée par l’administrateur'
    );
    if (existing) {
      addNotification(
        existing.user_id,
        'Mise à jour de votre demande',
        `Votre demande de ${existing.kind === 'deposit' ? 'dépôt' : 'retrait'} a été ${
          decision === 'approve' ? 'approuvée' : 'rejetée'
        }.`
      );
    }
    const autoCredit =
      decision === 'approve' &&
      existing &&
      existing.kind === 'deposit' &&
      (meta?.declared_currency === 'USD' || meta?.declared_currency === 'XOF');
    if (autoCredit) {
      creditDeposit(
        requestId,
        actor,
        'Dépôt approuvé après vérification du TXID et du montant',
        meta.declared_usdt,
        '1',
        'Valeur USD/XOF convertie au taux publié à la demande'
      );
      state = 'credited_test';
    }
    res.json({
      state,
      notice: autoCredit
        ? 'Demande approuvée et solde mis à jour.'
        : 'Décision administrative enregistrée.',
    });
  } catch {
    res.status(400).json({ error: 'Demande invalide ou déjà traitée.' });
  }
});

app.post('/api/manual/admin/credit', requireAuth, requireAdmin, requireCsrf, (req, res) => {
  const actor = `admin:${req.session.user.id}`;
  const data = req.body || {};
  try {
    const changed = creditDeposit(
      data.id,
      actor,
      data.reason,
      data.usdt,
      data.rate,
      data.source
    );
    res.json({
      changed,
      notice: 'Crédit manuel enregistré après vérification par l’administrateur.',
    });
  } catch {
    res.status(400).json({ error: 'Demande invalide ou déjà traitée.' });
  }
});

app.post('/api/manual/admin/complete', requireAuth, requireAdmin, requireCsrf, (req, res) => {
  const actor = `admin:${req.session.user.id}`;
  const data = req.body || {};
  try {
    const changed = completeWithdrawal(data.id, actor, data.reason, data.txid);
    res.json({
      changed,
      notice: 'Paiement manuel enregistré. Le site n’a effectué aucun transfert.',
    });
  } catch {
    res.status(400).json({ error: 'Demande invalide ou déjà traitée.' });
  }
});

app.post('/api/admin/users/status', requireAuth, requireAdmin, requireCsrf, (req, res) => {
  const { user_id: uid, active } = req.body || {};
  if (typeof uid !== 'number' || !Number.isInteger(uid) || uid <= 0 || typeof active !== 'boolean') {
    return res.status(400).json({ error: 'Paramètres invalides.' });
  }
  if (uid === req.session.user.id) {
    return res.status(400).json({ error: 'Vous ne pouvez pas suspendre votre propre compte.' });
  }
  const user = store.users.find((u) => u.id === uid);
  if (!user) return res.status(404).json({ error: 'Client introuvable.' });
  user.is_active = active;
  addAudit(uid, active ? 'admin_activate' : 'admin_suspend');
  res.json({ ok: true });
});

app.post('/api/admin/users/adjust-balance', requireAuth, requireAdmin, requireCsrf, (req, res) => {
  const { user_id: uid, available_usd, accrued_usd, reason } = req.body || {};
  if (typeof uid !== 'number' || !Number.isInteger(uid) || uid <= 0) {
    return res.status(400).json({ error: 'Identifiant client invalide.' });
  }
  const user = store.users.find((u) => u.id === uid);
  if (!user) return res.status(404).json({ error: 'Client introuvable.' });

  const hasAvailable = available_usd !== undefined && available_usd !== null && String(available_usd).trim() !== '';
  const hasAccrued = accrued_usd !== undefined && accrued_usd !== null && String(accrued_usd).trim() !== '';
  if (!hasAvailable && !hasAccrued) {
    return res.status(400).json({ error: 'Indiquez au moins un montant à modifier.' });
  }

  let cleanReason = '';
  if (reason !== undefined && reason !== null && String(reason).trim() !== '') {
    try {
      cleanReason = validText(String(reason), 200);
    } catch {
      return res.status(400).json({ error: 'Motif invalide.' });
    }
  }

  try {
    const actor = `admin:${req.session.user.id}`;
    setupSystemAccounts();
    setupUserAccounts(uid);

    if (hasAvailable) {
      const targetAvailableCents = parseNonNegativeCents(available_usd);
      const currentAvailableCents = getAccountBalance(`user:${uid}:available`);
      const delta = targetAvailableCents - currentAvailableCents;
      if (delta !== 0) {
        const key = `admin-bal:${uid}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`;
        const lines =
          delta > 0
            ? [
                ['external:operator', -delta],
                [`user:${uid}:available`, delta],
              ]
            : [
                [`user:${uid}:available`, delta],
                ['external:operator', -delta],
              ];
        postLedgerTx(key, 'admin_balance_adjust', lines);
        store.ledger.push({
          id: store.nextLedgerId++,
          user_id: uid,
          kind: 'admin_adjustment',
          amount_usd_minor: delta,
          amount_xof_minor: null,
          created_at: nowIso(),
          description: cleanReason || `Ajustement administratif du solde disponible (${actor})`,
        });
        addAudit(uid, `admin_balance_adjust:${delta}`);
      }
    }

    if (hasAccrued) {
      const targetAccruedCents = parseNonNegativeCents(accrued_usd);
      const inv = listInvestmentsForUser(uid);
      const baseAccruedCents = inv
        .filter((x) => x.status !== 'settled')
        .reduce((acc, x) => acc + x.total_accrued_cents, 0);
      const currentEffectiveCents = Math.max(0, baseAccruedCents + (user.accrued_adjustment_cents || 0));
      const deltaAccrued = targetAccruedCents - currentEffectiveCents;
      if (deltaAccrued !== 0) {
        user.accrued_adjustment_cents = targetAccruedCents - baseAccruedCents;
        store.ledger.push({
          id: store.nextLedgerId++,
          user_id: uid,
          kind: 'admin_earnings_adjustment',
          amount_usd_minor: deltaAccrued,
          amount_xof_minor: null,
          created_at: nowIso(),
          description: cleanReason || `Ajustement administratif des gains en cours (${actor})`,
        });
        addAudit(uid, `admin_earnings_adjust:${deltaAccrued}`);
      }
    }

    const dash = userDashboardData(user);
    res.json({
      ok: true,
      available_usd: dash.available_usd,
      invested_usd: dash.invested_usd,
      reserved_usd: dash.reserved_usd,
      accrued_usd: dash.accrued_usd,
      total_balance_usd: Number((dash.available_usd + dash.invested_usd + dash.reserved_usd).toFixed(2)),
    });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Ajustement invalide.' });
  }
});

app.post('/api/admin/support/reply', requireAuth, requireAdmin, requireCsrf, (req, res) => {
  const { user_id: uid, message } = req.body || {};
  const msg = String(message || '').trim();
  if (typeof uid !== 'number' || !Number.isInteger(uid) || msg.length < 1 || msg.length > 2000) {
    return res.status(400).json({ error: 'Réponse invalide.' });
  }
  const user = store.users.find((u) => u.id === uid);
  if (!user) return res.status(404).json({ error: 'Client introuvable.' });

  store.supportMessages.push({
    id: store.nextSupportId++,
    user_id: uid,
    sender: 'admin',
    message: msg,
    created_at: nowIso(),
    read_at: null,
  });
  addNotification(uid, 'Réponse du support', msg.slice(0, 300));
  res.status(201).json({ ok: true });
});

app.post(['/api/deposit', '/api/withdraw'], requireAuth, requireCsrf, (req, res) => {
  res.status(503).json({
    error: 'Service non activé : aucune transaction réelle ne peut être effectuée.',
  });
});

app.post('/api/*', (req, res) => {
  res.status(404).json({ error: 'Action introuvable.' });
});

// ---------------------------------------------------------------------------
// Static & SPA Routes
// ---------------------------------------------------------------------------
const STATIC_WHITELIST = new Set([
  '/app.js',
  '/style.css',
  '/logo.png',
  '/manifest.webmanifest',
  '/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-512-maskable.png',
]);

app.get(['/', '/admin', '/admin/', '/index.html'], (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(STATIC_DIR, 'index.html'));
});

app.get('*', (req, res) => {
  if (!STATIC_WHITELIST.has(req.path)) {
    return res.status(404).json({ error: 'Page introuvable.' });
  }
  const filePath = path.join(STATIC_DIR, req.path.slice(1));
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Fichier introuvable.' });
  }
  res.setHeader('Cache-Control', 'no-cache');
  if (req.path.endsWith('.webmanifest')) {
    res.type('application/manifest+json; charset=utf-8');
  }
  res.sendFile(filePath);
});

// Background settlement worker
setInterval(() => {
  try {
    const stats = settleDue();
    if (stats.completed || stats.awaiting_funding) {
      console.log('Échéances :', stats);
    }
  } catch (err) {
    console.error('Erreur de traitement des échéances', err);
  }
}, 60_000).unref();

app.listen(PORT, HOST, () => {
  console.log(`DO IT: http://${HOST}:${PORT} | transferts manuels`);
});

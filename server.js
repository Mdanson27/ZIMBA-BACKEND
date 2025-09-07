// server.js — Zimba Rent API (CommonJS)
// Firebase Admin + Firestore + Nodemailer + Cron
// ==================================================================
// This matches the frontend you have:
// - Stats/leaderboard/calendar shape
// - Payments list (normalized dates for modal)
// - Mark-paid + branded receipt emails
// - Reminder logs + reminder emails
// - CSV exports
// - Idempotency + dev-bypass auth + cron reminders
// ==================================================================

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const nodemailer = require('nodemailer');
const cron = require('node-cron');
const crypto = require('crypto');

const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
// bump when you change your terms text
const TERMS_VERSION = '2025-08-01';

// billing config
const BILLING_RATE       = Number(process.env.BILLING_RATE || 0.005); // 0.5%
const INVOICE_DUE_DAYS   = Number(process.env.INVOICE_DUE_DAYS || 7);
const INVOICE_GRACE_DAYS = Number(process.env.INVOICE_GRACE_DAYS || 3);

// tiny helper
function daysFromNow(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return d;
}

// ------------------------------------------------------------
// Firebase Admin (prefer env JSON; fallback to file path)
// ------------------------------------------------------------
let serviceAccount;
if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
} else {
  const saPath = process.env.FIREBASE_SERVICE_ACCOUNT || './firebaseServiceAccount.json';
  serviceAccount = require(saPath);
}

if (admin.apps.length === 0) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: process.env.FIREBASE_DB_URL || undefined,
  });
}
const db   = admin.firestore();
const auth = admin.auth();

// ------------------------------------------------------------
// Mail (Nodemailer)
// ------------------------------------------------------------
const EMAIL_HOST   = process.env.EMAIL_HOST || process.env.SMTP_SERVER;
const EMAIL_PORT   = Number(process.env.EMAIL_PORT || process.env.SMTP_PORT || 587);
const EMAIL_SECURE = String(process.env.EMAIL_SECURE || process.env.SMTP_SECURE || 'false') === 'true';
const EMAIL_USER   = process.env.EMAIL_USER || process.env.SMTP_USER;
const EMAIL_PASS   = process.env.EMAIL_PASS || process.env.SMTP_PASS;
const EMAIL_FROM   = process.env.EMAIL_FROM || EMAIL_USER;

const transporter = nodemailer.createTransport({
  host: EMAIL_HOST,
  port: EMAIL_PORT,
  secure: EMAIL_SECURE,
  auth: EMAIL_USER ? { user: EMAIL_USER, pass: EMAIL_PASS } : undefined,
});
transporter.verify().then(
  () => console.log('[mail] transporter ready'),
  (e)  => console.warn('[mail] verify failed:', e?.message)
);

// ------------------------------------------------------------
// Brand / Email helpers
// ------------------------------------------------------------
const BRAND_NAME      = process.env.BRAND_NAME      || 'Zimba Rent';
const BRAND_URL       = process.env.BRAND_URL       || '';
const BRAND_COLOR     = process.env.BRAND_COLOR     || '#153e75'; // deep blue
const BRAND_ACCENT    = process.env.BRAND_ACCENT    || '#f6ad1b'; // warm amber
const BRAND_LOGO_URL  = process.env.BRAND_LOGO_URL  || '';
const SUPPORT_EMAIL   = process.env.SUPPORT_EMAIL   || EMAIL_FROM || '';
const SUPPORT_PHONE   = process.env.SUPPORT_PHONE   || '';
const COMPANY_ADDRESS = process.env.COMPANY_ADDRESS || '';

// --- Admin allowlist (comma-separated emails) ---
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '')
  .split(',')
  .map(s => s.trim().toLowerCase())
  .filter(Boolean);


const TZ = 'Africa/Kampala';
const now = () => new Date();
const yyyyMm = (d = now()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const UGX = (n) => `UGX ${Number(n || 0).toLocaleString('en-UG')}`;

function firstMonday(year, monthIndex) {
  const d = new Date(year, monthIndex, 1);
  const offset = (1 - d.getDay() + 7) % 7; // Monday = 1
  d.setDate(d.getDate() + offset);
  return d;
}
const normalizeBase = (v) => (String(v || 'first').toLowerCase().replace(/[^a-z]/g, '') === 'firstmonday' ? 'firstmonday' : 'first');
function computeDueDateForTenant(tenant, ref = now()) {
  const base = normalizeBase(tenant?.dueDayBase);
  const y = ref.getFullYear();
  const m = ref.getMonth();
  return base === 'firstmonday' ? firstMonday(y, m) : new Date(y, m, 1);
}
function computeDueDateForMonth(tenant, monthStr) {
  const [y, m] = (monthStr || yyyyMm()).split('-').map((n) => Number(n));
  const ref = new Date(y, m - 1, 15);
  return computeDueDateForTenant(tenant, ref);
}
function daysBetween(a, b) {
  const A = new Date(a.getFullYear(), a.getMonth(), a.getDate());
  const B = new Date(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((B - A) / (24 * 60 * 60 * 1000));
}
const reqStr = (v) => (typeof v === 'string' ? v.trim() : '');
const numOr = (v, d = 0) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
// Consistent reminder window (use in cron + manual)
function shouldSendReminder(refDate, due) {
  const diff = daysBetween(refDate, due); // + ahead, 0 on day, - overdue
  const preDue  = diff >= 3 && diff <= 5;
  const onDue   = diff === 0;
  const postDue = diff < 0 && Math.abs(diff) <= 14; // daily for 14 days
  return { preDue, onDue, postDue, ok: (preDue || onDue || postDue) };
}


function lastNMonths(n, from = now()) {
  const out = [];
  let y = from.getFullYear();
  let m = from.getMonth() + 1; // 1..12
  for (let i = 0; i < n; i++) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  return out;
}

function emailShell({ preheader = '', title = '', bodyHtml = '' }) {
  const logo = BRAND_LOGO_URL
    ? `<img src="${BRAND_LOGO_URL}" alt="${BRAND_NAME}" height="32" style="display:block;max-width:160px;height:auto;">`
    : `<div style="font-weight:700;font-size:18px;color:#fff;letter-spacing:.3px">${BRAND_NAME}</div>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="x-apple-disable-message-reformatting">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>
    @media (prefers-color-scheme: dark) {
      .card { background:#14171a !important; color:#e6e6e6 !important; }
      .muted { color:#a8b3bd !important; }
      .divider { background:#2a2f35 !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background:#f6f8fb;font-family:Inter,Segoe UI,Arial,sans-serif;">
  <span style="display:none !important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden">${preheader}</span>
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#f6f8fb">
    <tr>
      <td>
        <table role="presentation" cellpadding="0" cellspacing="0" width="640" align="center" style="width:640px;max-width:100%;margin:0 auto">
          <tr>
            <td style="padding:18px 20px;background:${BRAND_COLOR};border-bottom:3px solid ${BRAND_ACCENT};">
              ${logo}
            </td>
          </tr>
          <tr>
            <td class="card" style="background:#ffffff;border-radius:14px;padding:24px;margin:24px 20px;box-shadow:0 6px 24px rgba(0,0,0,.06)">
              ${bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:16px 20px;text-align:center" class="muted">
              <div style="font-size:12px;color:#6b7280;">
                © ${new Date().getFullYear()} ${BRAND_NAME}${COMPANY_ADDRESS ? ` • ${COMPANY_ADDRESS}` : ''}<br/>
                ${SUPPORT_EMAIL ? `Support: <a href="mailto:${SUPPORT_EMAIL}" style="color:${BRAND_COLOR};text-decoration:none">${SUPPORT_EMAIL}</a>` : ''}
                ${SUPPORT_PHONE ? ` • ${SUPPORT_PHONE}` : ''}<br/>
                ${BRAND_URL ? `<a href="${BRAND_URL}" style="color:${BRAND_COLOR};text-decoration:none">${BRAND_URL}</a>` : ''}
              </div>
            </td>
          </tr>
          <tr><td style="height:20px"></td></tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// -------- Welcome / Terms email (send after registration) --------
async function sendWelcomeTermsEmail(toEmail, name = '') {
  if (!EMAIL_FROM || !toEmail) return; // skip silently if SMTP not configured

  const preheader = `Welcome to ${BRAND_NAME}. Please review our terms (${TERMS_VERSION}).`;
  const title = `${BRAND_NAME} • Welcome`;
  const termsLink = `${FRONTEND_URL}/terms`;
  const dashboardLink = `${FRONTEND_URL}/login`;

  const bodyHtml = `
    <h1 style="margin:0 0 8px 0;font-size:20px">Welcome${name ? `, ${name}` : ''}!</h1>
    <p style="margin:0 0 12px 0;color:#111">
      Thanks for creating a ${BRAND_NAME} account. Here’s a quick summary and a link to the full Terms.
    </p>

    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:8px 0 12px 0">
      <tr><td style="padding:8px 0;color:#6b7280;width:180px">Billing Model</td><td style="padding:8px 0;">${(BILLING_RATE*100).toFixed(2)}% of rent collected (monthly)</td></tr>
      <tr><td style="padding:8px 0;color:#6b7280">Invoice Due</td><td style="padding:8px 0;">${INVOICE_DUE_DAYS} days from issue date</td></tr>
      <tr><td style="padding:8px 0;color:#6b7280">Grace Period</td><td style="padding:8px 0;">${INVOICE_GRACE_DAYS} days after due</td></tr>
      <tr><td colspan="2" class="divider" style="height:1px;background:#eef1f5"></td></tr>
    </table>

    <p style="margin:0 0 12px 0;color:#111">
      <strong>Payment instructions will be sent to your email.</strong> Never share one-time codes or passwords.
    </p>

    <p style="margin:14px 0 18px 0">
      <a href="${termsLink}" style="display:inline-block;margin-right:10px;padding:10px 14px;border-radius:8px;background:${BRAND_COLOR};color:#fff;text-decoration:none">Read the full Terms</a>
      <a href="${dashboardLink}" style="display:inline-block;padding:10px 14px;border-radius:8px;background:${BRAND_ACCENT};color:#111;text-decoration:none">Open Dashboard</a>
    </p>

    <p class="muted" style="margin:8px 0 0 0;color:#6b7280;font-size:13px">
      Version: ${TERMS_VERSION}. You can review the complete text any time at ${termsLink}.
    </p>
  `;

  const html = emailShell({ preheader, title, bodyHtml });
  const text = [
    `Welcome to ${BRAND_NAME}`,
    ``,
    `Billing: ${(BILLING_RATE*100).toFixed(2)}% of rent collected`,
    `Invoice due: ${INVOICE_DUE_DAYS} days • Grace: ${INVOICE_GRACE_DAYS} days`,
    `Payment instructions will be sent to your email.`,
    `Terms (${TERMS_VERSION}): ${FRONTEND_URL}/terms`,
    `Dashboard: ${FRONTEND_URL}/login`,
  ].join('\n');

  await transporter.sendMail({
    from: EMAIL_FROM,
    to: toEmail,
    subject: `Welcome to ${BRAND_NAME} • Terms ${TERMS_VERSION}`,
    html,
    text,
  });
}


// ------------------------------------------------------------
// Express app
// ------------------------------------------------------------
const app = express();
app.set('trust proxy', true);



app.use(express.json({ limit: '1mb' }));
app.use(
  cors({
    origin: [
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      process.env.CORS_ORIGIN || '',
    ].filter(Boolean),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-dev-uid', 'Idempotency-Key'],
  })
);

// simple request logger (dev-friendly)
app.use((req, _res, next) => {
  if (process.env.REQUEST_LOG === '1') {
    console.log(`${req.method} ${req.originalUrl}`);
  }
  next();
});

// ------------------------------------------------------------
// Idempotency (prevents double submit when client shows loader)
// Usage: send a unique header "Idempotency-Key" per action
// ------------------------------------------------------------
async function enforceIdempotency(req, res, next) {
  try {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    const key = req.get('Idempotency-Key');
    if (!key) return next();

    const ll = req.landlordId || req.get('x-dev-uid') || 'anonymous';
    const docId = crypto.createHash('sha256').update(`${ll}:${key}`).digest('hex');
    const ref = db.collection('idempotency').doc(docId);
    const snap = await ref.get();

    if (snap.exists) {
      const data = snap.data();
      const createdAt = data.createdAt?.toDate?.() || data.createdAt || new Date(0);
      if (Date.now() - new Date(createdAt).getTime() < 10 * 60 * 1000) {
        return res.status(409).json({ error: 'Duplicate request (idempotency)' });
      }
    }
    await ref.set({ createdAt: admin.firestore.FieldValue.serverTimestamp(), method: req.method, path: req.path }, { merge: true });
    next();
  } catch (e) {
    console.warn('[idempotency]', e?.message);
    next();
  }
}

// ------------------------------------------------------------
// Auth middleware (with dev bypass)
// ------------------------------------------------------------
// ------------------------------------------------------------
// Auth + Account + Gating (terms + billing)
// ------------------------------------------------------------
const UNGATED_PATHS = [
  '/api/health',
  '/api/version',
  '/api/terms',
  '/api/account',
  '/api/account/accept-terms',
  '/api/register',
  '/api/auth/send-reset',          //  <-- add this
  '/api/billing/invoices'
];



function isUngated(path) {
  return UNGATED_PATHS.some(p => path === p)
      || path.startsWith('/api/billing/')
      || path.startsWith('/api/admin/'); // allow admin routes through gating
}


async function ensureLandlord(uid, email) {
  const ref = db.collection('landlords').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    await ref.set({
      email: email || '',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      acceptedTermsVersion: null,
      acceptedTermsAt: null,
      subscriptionStatus: 'trial',
      trialEndsAt: admin.firestore.Timestamp.fromDate(daysFromNow(14)), // 14-day trial
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
  }
  const after = await ref.get();
  return { id: after.id, ...after.data() };
}

function hasActiveAccess(acc) {
  if (!acc) return false;
  if (acc.acceptedTermsVersion !== TERMS_VERSION) return false;

  // NEW: suspension always blocks, even during trial
  if (String(acc.subscriptionStatus || '').toLowerCase() === 'suspended') {
    return false;
  }

  // Trial allows access if still active
  const trialEnd = acc.trialEndsAt?.toDate?.() || acc.trialEndsAt;
  if (trialEnd && new Date() < new Date(trialEnd)) return true;

  // Otherwise require an active subscription
  return String(acc.subscriptionStatus || '').toLowerCase() === 'active';
}



async function authenticate(req, res, next) {
  try {
    if (String(process.env.DEV_BYPASS_AUTH || 'false') === 'true') {
      req.landlordId = req.get('x-dev-uid') || process.env.DEV_BYPASS_UID || 'dev-test';
      req.account = await ensureLandlord(req.landlordId, 'dev@example.com');
      return next();
    }

    const header = String(req.headers.authorization || '');
    if (!header.startsWith('Bearer ')) return res.status(401).json({ error: 'Missing auth token' });
    const token = header.slice('Bearer '.length);
    const decoded = await auth.verifyIdToken(token);
    req.landlordId = decoded.uid;

    req.account = await ensureLandlord(decoded.uid, decoded.email || '');

    if (isUngated(req.path)) return next();

    if (req.account.acceptedTermsVersion !== TERMS_VERSION) {
      return res.status(451).json({ error: 'terms_not_accepted', version: TERMS_VERSION });
    }
// suspend if most-overdue invoice is past due + grace
const overdue = await getMostOverdueInvoice(req.landlordId);
if (overdue) {
  // mark suspended (one-time)
  if (req.account.subscriptionStatus !== 'suspended') {
    await db.collection('landlords').doc(req.landlordId).set({
      subscriptionStatus: 'suspended',
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
  }
  return res.status(402).json({ error: 'invoice_unpaid', invoice: {
    id: overdue.id, month: overdue.month, amountUGX: overdue.amountUGX,
    dueAt: overdue.dueAt?.toDate?.() || overdue.dueAt || null, status: overdue.status
  }});
}

    if (!hasActiveAccess(req.account)) {
      return res.status(402).json({ error: 'payment_required' });
    }

    next();
  } catch (err) {
    console.error('[auth] verify failed:', err?.message);
    res.status(401).json({ error: 'Invalid token' });
  }
}
// ------------------------------------------------------------
// Admin guard (email allowlist)
// ------------------------------------------------------------
async function requireAdmin(req, res, next) {
  try {
    let email = (req.account?.email || '').toLowerCase();
    if (!email && req.landlordId) {
      const u = await auth.getUser(req.landlordId);
      email = (u.email || '').toLowerCase();
    }
    if (!ADMIN_EMAILS.includes(email)) {
      return res.status(403).json({ error: 'admin_only' });
    }
    next();
  } catch (e) {
    console.error('[admin check]', e?.message);
    res.status(403).json({ error: 'admin_only' });
  }
}


// ------------------------------------------------------------
// Invoicing helpers (email-invoice model)
// ------------------------------------------------------------
const PAY_NAME        = process.env.PAY_NAME || 'Zimba Rent';
const PAY_MOMO        = process.env.PAY_MOMO || '';
const PAY_BANK_NAME   = process.env.PAY_BANK_NAME || '';
const PAY_BANK_ACCOUNT= process.env.PAY_BANK_ACCOUNT || '';
const PAY_BANK_HOLDER = process.env.PAY_BANK_HOLDER || '';

function yyyymm(d) { return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`; }
function startOfMonth(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
function endOfMonth(d)   { return new Date(d.getFullYear(), d.getMonth()+1, 0); }

async function computeCollectedFor(landlordId, monthStr) {
  // Sum all payments.amount for landlord+month
  const snap = await db.collection('payments')
    .where('landlordId', '==', landlordId)
    .where('month', '==', monthStr)
    .get();
  return snap.docs.reduce((sum, d) => sum + Number(d.data().amount || 0), 0);
}

async function ensureInvoiceForMonth(landlord, monthStr) {
  const q = await db.collection('invoices')
    .where('landlordId', '==', landlord.id || landlord)
    .where('month', '==', monthStr)
    .limit(1).get();
  if (!q.empty) return { id: q.docs[0].id, ...q.docs[0].data() };

  const base = await computeCollectedFor(landlord.id || landlord, monthStr);
  const fee  = Math.round(base * BILLING_RATE);
  const issuedAt = new Date();
  const dueAt    = daysFromNow(INVOICE_DUE_DAYS);

  const ref = await db.collection('invoices').add({
    landlordId: landlord.id || landlord,
    email: landlord.email || '',
    month: monthStr,
    baseAmountUGX: base,
    rate: BILLING_RATE,
    amountUGX: fee,
    status: 'open',            // open | paid | overdue | pending
    issuedAt: admin.firestore.Timestamp.fromDate(issuedAt),
    dueAt: admin.firestore.Timestamp.fromDate(dueAt),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  const inv = { id: ref.id, landlordId: landlord.id || landlord, month: monthStr, baseAmountUGX: base, rate: BILLING_RATE, amountUGX: fee, status: 'open', issuedAt, dueAt };
  await sendInvoiceEmail(landlord.email || '', inv);
  return inv;
}

async function getMostOverdueInvoice(landlordId) {
  const nowd = new Date();
  const snap = await db.collection('invoices')
    .where('landlordId', '==', landlordId)
    .where('status', 'in', ['open','overdue'])
    .orderBy('dueAt','asc')
    .limit(1)
    .get();
  if (snap.empty) return null;
  const inv = { id: snap.docs[0].id, ...snap.docs[0].data() };
  const due = inv.dueAt?.toDate?.() || inv.dueAt;
  if (!due) return null;
  const afterGrace = new Date(due.getTime() + INVOICE_GRACE_DAYS*864e5);
  return (afterGrace < nowd) ? inv : null;
}

async function sendInvoiceEmail(email, invoice) {
  if (!EMAIL_FROM) return;
  const title = `${BRAND_NAME} • Service Invoice — ${invoice.month}`;
  const prettyDue = new Intl.DateTimeFormat('en-UG', { dateStyle:'medium', timeZone: TZ }).format(invoice.dueAt);

  const bodyHtml = `
    <h1 style="margin:0 0 6px 0;font-size:20px">Service Invoice</h1>
    <p style="margin:6px 0 10px 0;color:#111">Hello, here is your invoice for <strong>${invoice.month}</strong>.</p>

    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:8px 0 12px 0">
      <tr><td style="padding:10px 0;color:#6b7280;width:180px">Billing Model</td><td style="padding:10px 0;">${(BILLING_RATE*100).toFixed(2)}% of rent collected</td></tr>
      <tr><td style="padding:10px 0;color:#6b7280">Collected (base)</td><td style="padding:10px 0;">${UGX(invoice.baseAmountUGX || 0)}</td></tr>
      <tr><td style="padding:10px 0;color:#6b7280">Service Fee</td><td style="padding:10px 0;font-weight:700;color:${BRAND_COLOR}">${UGX(invoice.amountUGX || 0)}</td></tr>
      <tr><td style="padding:10px 0;color:#6b7280">Due Date</td><td style="padding:10px 0;">${prettyDue}</td></tr>
      <tr><td colspan="2" class="divider" style="height:1px;background:#eef1f5"></td></tr>
    </table>

    <p style="margin:0 0 10px 0;color:#111">Pay to:</p>
    <ul style="margin:0 0 12px 18px;color:#374151">
      ${PAY_MOMO ? `<li><strong>Mobile Money:</strong> ${PAY_MOMO}${PAY_NAME ? ` (${PAY_NAME})` : ''}</li>` : ``}
      ${PAY_BANK_NAME ? `<li><strong>Bank:</strong> ${PAY_BANK_NAME} • ${PAY_BANK_ACCOUNT} • ${PAY_BANK_HOLDER}</li>` : ``}
    </ul>

    ${PAY_MOMO ? `
    <p style="margin:0 0 12px 0;color:#b91c1c">
      <strong>Send ONLY to this official number:</strong> ${PAY_MOMO}${PAY_NAME ? ` (${PAY_NAME})` : ''}. We will never ask you to pay to a different number via email or WhatsApp.
    </p>` : ``}

    <p class="muted" style="margin:8px 0 0 0;color:#6b7280;font-size:13px">
      After payment, please click "Mark Invoice Paid" in your dashboard. Access is suspended if an invoice remains unpaid beyond the grace period.
    </p>`;

  const html = emailShell({ preheader: `Invoice for ${invoice.month} due ${prettyDue}`, title, bodyHtml });

  const text = [
    `Service Invoice — ${invoice.month}`,
    `Billing: ${(BILLING_RATE*100).toFixed(2)}% of rent collected`,
    `Collected: UGX ${invoice.baseAmountUGX}`,
    `Fee: UGX ${invoice.amountUGX}`,
    `Due: ${prettyDue}`,
    PAY_MOMO ? `Mobile Money ONLY: ${PAY_MOMO}${PAY_NAME ? ` (${PAY_NAME})` : ''}` : '',
    PAY_MOMO ? `We never change payment numbers by email or WhatsApp.` : '',
    PAY_BANK_NAME ? `Bank: ${PAY_BANK_NAME} • ${PAY_BANK_ACCOUNT} • ${PAY_BANK_HOLDER}` : '',
  ].filter(Boolean).join('\n');

  await transporter.sendMail({
    from: EMAIL_FROM,
    to: email,
    subject: `Invoice – ${invoice.month} | ${BRAND_NAME}`,
    html,
    text,
  });
}



// ------------------------------------------------------------
// Health / version
// ------------------------------------------------------------
app.get('/api/health', (_req, res) =>
  res.json({
    ok: true,
    time: now().toISOString(),
    devBypass: String(process.env.DEV_BYPASS_AUTH || 'false') === 'true',
  })
);
app.get('/api/version', (_req, res) => res.json({ name: BRAND_NAME, version: '2025.05.1' }));

// Read current landlord account
app.get('/api/account', authenticate, async (req, res) => {
  const a = req.account || {};
  // show any most-overdue invoice (for banners)
  const overdue = await getMostOverdueInvoice(req.landlordId);
  res.json({
    uid: req.landlordId,
    email: a.email || '',
    acceptedTermsVersion: a.acceptedTermsVersion || null,
    trialEndsAt: a.trialEndsAt?.toDate?.() || a.trialEndsAt || null,
    subscriptionStatus: a.subscriptionStatus || 'trial',
    currentPeriodEnd: a.currentPeriodEnd?.toDate?.() || a.currentPeriodEnd || null,
    termsVersionRequired: TERMS_VERSION,
    overdueInvoice: overdue ? {
      id: overdue.id,
      month: overdue.month,
      amountUGX: overdue.amountUGX,
      dueAt: overdue.dueAt?.toDate?.() || overdue.dueAt || null,
      status: overdue.status
    } : null
  });
});


// Terms payload (simple, you can serve a hosted doc instead)
const TERMS_MD = `
# ${BRAND_NAME} — Terms of Service
**Version:** ${TERMS_VERSION}  
**Effective date:** ${TERMS_VERSION}

> These Terms govern your use of ${BRAND_NAME}. By clicking **“I accept”** or by using the service, you agree to this agreement.

## 1) Overview
${BRAND_NAME} provides tools for tracking tenants, recording rent, sending reminders/receipts, and issuing monthly service invoices. We keep it simple, reliable, and transparent.

## 2) Pricing & Billing
| Item | Value |
| --- | --- |
| Billing model | **${(BILLING_RATE * 100).toFixed(2)}% of rent collected** (for the previous calendar month) |
| Invoice due | **${INVOICE_DUE_DAYS} days** from the invoice date |
| Grace period | **${INVOICE_GRACE_DAYS} days** after the due date |
| Suspension | Access may be **suspended** if an invoice remains unpaid beyond grace |

- Fees are computed from payments recorded in the system (whether entered manually or imported).  
- You are responsible for ensuring payment records are accurate before month-end.

## 3) How to Pay
${PAY_MOMO ? `- **Mobile Money:** ${PAY_MOMO}${PAY_NAME ? ` (${PAY_NAME})` : ''}` : ''}
${PAY_BANK_NAME ? `- **Bank:** ${PAY_BANK_NAME} • **Acc:** ${PAY_BANK_ACCOUNT}${PAY_BANK_HOLDER ? ` • **Holder:** ${PAY_BANK_HOLDER}` : ''}` : ''}
- Include a clear **reference** (landlord/tenant/property) with your payment.  
- After paying, mark the invoice as paid in your dashboard (or reply to the invoice email with proof).

## 4) Access & Suspension
- If an invoice is unpaid after the grace period, your account may be **suspended** until payment is confirmed.  
- During suspension, your data remains stored. Access is restored after payment confirmation.

## 5) Communications
- The service can send **email reminders** and **payment receipts** on your behalf.  
- Delivery is best-effort and depends on third-party providers; no uptime or delivery SLA is provided.

## 6) Data & Privacy
- You own your data. We process it only to provide and improve the service.  
- We use industry-standard security practices, but you must protect your login credentials.  
- We may analyze de-identified aggregate usage to improve features and reliability.

## 7) Acceptable Use
- Don’t use the service to send spam or unlawful content.  
- Follow applicable laws regarding tenant communications and data protection.

## 8) Changes to the Service or Terms
- We may reasonably update features or these Terms. Material changes will bump the **version** above.  
- Continued use after a new version is published and you click **“I accept”** means you agree to the new Terms.

## 9) Termination
- You may stop using the service at any time. We may suspend or terminate for material breach (including non-payment).  
- On termination, you may request the data exports supported by the product.

## 10) Governing Law
- These Terms are governed by the laws of **Uganda**, without regard to conflict-of-law rules.

## 11) Contact
${SUPPORT_EMAIL ? `- Email: **${SUPPORT_EMAIL}**` : ''}
${SUPPORT_PHONE ? `- Phone: **${SUPPORT_PHONE}**` : ''}
${COMPANY_ADDRESS ? `- Address: **${COMPANY_ADDRESS}**` : ''}

> _This content is for convenience only and does not constitute legal advice._
`;

app.get('/api/terms', (_req, res) => res.json({ version: TERMS_VERSION, text: TERMS_MD }));

app.post('/api/account/accept-terms', authenticate, async (req, res) => {
  await db.collection('landlords').doc(req.landlordId).set({
    acceptedTermsVersion: TERMS_VERSION,
    acceptedTermsAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
  res.json({ ok: true, version: TERMS_VERSION });
});


// ------------------------------------------------------------
// (Optional) Register landlord
// ------------------------------------------------------------
app.post('/api/register', async (req, res) => {
  try {
    const email = reqStr(req.body.email);
    const password = reqStr(req.body.password);
    const name = reqStr(req.body.name || '');
    if (!email || !password) return res.status(400).json({ error: 'email and password required' });

    const user = await auth.createUser({ email, password, displayName: name });
    await db.collection('landlords').doc(user.uid).set({
      email,
      name,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // NEW ➜ send welcome email with Terms (best-effort, don’t block response)
    sendWelcomeTermsEmail(email, name).catch((e) => console.warn('[welcome-terms]', e?.message));

    res.status(201).json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ------------------------------------------------------------------
// Auth: password reset (server-sent email)
// Body: { email: string }
// Always returns { ok: true } to avoid account enumeration
// ------------------------------------------------------------------
app.post('/api/auth/send-reset', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim();
    if (!email) return res.status(400).json({ message: 'Email required' });

    // Build secure reset link via Firebase Admin
    const link = await auth.generatePasswordResetLink(email, {
      url: `${FRONTEND_URL}/login?reset=1`,
      handleCodeInApp: false,
    });

    const title = `${BRAND_NAME} — Reset your password`;
    const bodyHtml = `
      <h1 style="margin:0 0 10px 0;font-size:20px">Reset your password</h1>
      <p style="margin:0 0 12px 0;color:#111">
        Click the button below to reset your ${BRAND_NAME} password.
      </p>
      <p style="margin:0 0 16px 0">
        <a href="${link}" style="display:inline-block;padding:10px 16px;border-radius:8px;background:${BRAND_COLOR};color:#fff;text-decoration:none">
          Reset password
        </a>
      </p>
      <p class="muted" style="margin:8px 0 0 0;color:#6b7280;font-size:13px">
        If you didn’t request this, you can safely ignore this email.
      </p>
    `;
    const html = emailShell({ preheader: 'Password reset request', title, bodyHtml });

    await transporter.sendMail({
      from: EMAIL_FROM,
      to: email,
      subject: `Reset your password | ${BRAND_NAME}`,
      html,
      text: `Reset your password: ${link}`,
    });

    // IMPORTANT: don't leak whether the email exists
    return res.json({ ok: true });
  } catch (e) {
    // Hide user-not-found to prevent enumeration
    if (e.code === 'auth/user-not-found') return res.json({ ok: true });
    console.error('[send-reset]', e?.message || e);
    return res.status(500).json({ message: 'Failed to send reset email' });
  }
});

// ==================================================================
// Properties
// ==================================================================
app.post('/api/properties', authenticate, enforceIdempotency, async (req, res) => {
  try {
    const payload = {
      landlordId: req.landlordId,
      name: reqStr(req.body.name),
      type: reqStr(req.body.type || 'apartment'), // apartment | house | commercial
      city: reqStr(req.body.city),
      address: reqStr(req.body.address),
      clientName: reqStr(req.body.clientName),
      bedrooms: numOr(req.body.bedrooms, 0),
      bathrooms: numOr(req.body.bathrooms, 0),
      units: numOr(req.body.units, 0),
      floors: numOr(req.body.floors, 0),
      sizeSqm: numOr(req.body.sizeSqm, 0),
      yearBuilt: numOr(req.body.yearBuilt, 0),
      imageUrl: reqStr(req.body.imageUrl),
      archived: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    if (!payload.name) return res.status(400).json({ error: 'Property name is required' });

    const ref = await db.collection('properties').add(payload);
    res.status(201).json({ id: ref.id, ...payload });
  } catch (err) {
    console.error('[properties:create]', err);
    res.status(500).json({ error: 'Failed to create property' });
  }
});

app.get('/api/properties', authenticate, async (req, res) => {
  try {
    const month = yyyyMm(now());
    const propSnap = await db
      .collection('properties')
      .where('landlordId', '==', req.landlordId)
      .where('archived', '==', false)
      .get();

    const properties = propSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

    // Preload tenants for all properties (active only)
    const tenantsByProp = {};
    await Promise.all(
      properties.map(async (p) => {
        const tSnap = await db
          .collection('tenants')
          .where('landlordId', '==', req.landlordId)
          .where('propertyId', '==', p.id)
          .where('archived', '==', false)
          .get();

        const tenants = await Promise.all(
          tSnap.docs.map(async (tDoc) => {
            const t = { id: tDoc.id, ...tDoc.data() };
            const paySnap = await db
              .collection('payments')
              .where('tenantId', '==', t.id)
              .where('month', '==', month)
              .limit(1)
              .get();
            return { ...t, hasPaidThisMonth: !paySnap.empty };
          })
        );
        tenantsByProp[p.id] = tenants;
      })
    );

    res.json(properties.map((p) => ({ ...p, tenants: tenantsByProp[p.id] || [] })));
  } catch (err) {
    console.error('[properties:list]', err);
    res.status(500).json({ error: 'Failed to load properties' });
  }
});

app.get('/api/properties/:id', authenticate, async (req, res) => {
  try {
    const id = req.params.id;
    const doc = await db.collection('properties').doc(id).get();
    if (!doc.exists || doc.data().landlordId !== req.landlordId || doc.data().archived) {
      return res.status(404).json({ error: 'Not found' });
    }
    res.json({ id: doc.id, ...doc.data() });
  } catch (e) {
    res.status(500).json({ error: 'Failed to load property' });
  }
});

// Update property
app.patch('/api/properties/:id', authenticate, enforceIdempotency, async (req, res) => {
  try {
    const id = req.params.id;
    const doc = await db.collection('properties').doc(id).get();
    if (!doc.exists) return res.status(404).json({ error: 'Not found' });
    if (doc.data().landlordId !== req.landlordId) return res.status(403).json({ error: 'Forbidden' });

    const up = {
      name: reqStr(req.body.name || doc.data().name),
      type: reqStr(req.body.type || doc.data().type),
      city: reqStr(req.body.city ?? doc.data().city ?? ''),
      address: reqStr(req.body.address ?? doc.data().address ?? ''),
      clientName: reqStr(req.body.clientName ?? doc.data().clientName ?? ''),
      imageUrl: reqStr(req.body.imageUrl ?? doc.data().imageUrl ?? ''),
      bedrooms: numOr(req.body.bedrooms, doc.data().bedrooms || 0),
      bathrooms: numOr(req.body.bathrooms, doc.data().bathrooms || 0),
      units: numOr(req.body.units, doc.data().units || 0),
      floors: numOr(req.body.floors, doc.data().floors || 0),
      sizeSqm: numOr(req.body.sizeSqm, doc.data().sizeSqm || 0),
      yearBuilt: numOr(req.body.yearBuilt, doc.data().yearBuilt || 0),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    await db.collection('properties').doc(id).update(up);
    res.json({ ok: true });
  } catch (e) {
    console.error('[properties:update]', e);
    res.status(500).json({ error: 'Failed to update property' });
  }
});

// Archive property (soft delete) + cascade archive tenants
app.delete('/api/properties/:id', authenticate, enforceIdempotency, async (req, res) => {
  try {
    const id = req.params.id;
    const ref = db.collection('properties').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Not found' });
    if (snap.data().landlordId !== req.landlordId) return res.status(403).json({ error: 'Forbidden' });

    await ref.update({ archived: true, updatedAt: admin.firestore.FieldValue.serverTimestamp() });

    const tenants = await db
      .collection('tenants')
      .where('propertyId', '==', id)
      .where('landlordId', '==', req.landlordId)
      .where('archived', '==', false)
      .get();

    const batch = db.batch();
    tenants.forEach((d) =>
      batch.update(d.ref, { archived: true, updatedAt: admin.firestore.FieldValue.serverTimestamp() })
    );
    await batch.commit();

    res.json({ ok: true, archivedTenants: tenants.size });
  } catch (e) {
    console.error('[properties:archive]', e);
    res.status(500).json({ error: 'Failed to archive property' });
  }
});

// ==================================================================
// Tenants
// ==================================================================
app.post('/api/tenants', authenticate, enforceIdempotency, async (req, res) => {
  try {
    const propertyId = reqStr(req.body.propertyId);
    if (!propertyId) return res.status(400).json({ error: 'propertyId required' });

    const propDoc = await db.collection('properties').doc(propertyId).get();
    if (!propDoc.exists || propDoc.data().landlordId !== req.landlordId) {
      return res.status(403).json({ error: 'Property not found or not owned by you' });
    }

    const payload = {
      landlordId: req.landlordId,
      propertyId,
      fullName: reqStr(req.body.fullName),
      email: reqStr(req.body.email),
      whatsapp: reqStr(req.body.whatsapp || ''),
      rentAmount: numOr(req.body.rentAmount, 0),
      dueDayBase: normalizeBase(req.body.dueDayBase), // 'first' | 'firstmonday'
      note: reqStr(req.body.note || ''),
      avatarUrl: reqStr(req.body.avatarUrl || ''),
      archived: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    if (!payload.fullName) return res.status(400).json({ error: 'fullName required' });
    if (!payload.email) return res.status(400).json({ error: 'email required' });
    if (!payload.rentAmount) return res.status(400).json({ error: 'rentAmount required' });

    const ref = await db.collection('tenants').add(payload);
    res.status(201).json({ id: ref.id, ...payload });
  } catch (err) {
    console.error('[tenants:create]', err);
    res.status(500).json({ error: 'Failed to add tenant' });
  }
});

app.get('/api/tenants', authenticate, async (req, res) => {
  try {
    let q = db
      .collection('tenants')
      .where('landlordId', '==', req.landlordId)
      .where('archived', '==', false);
    if (req.query.propertyId) q = q.where('propertyId', '==', reqStr(req.query.propertyId));
    const snap = await q.get();
    const month = yyyyMm(now());

    const out = await Promise.all(
      snap.docs.map(async (doc) => {
        const t = { id: doc.id, ...doc.data() };
        const paySnap = await db
          .collection('payments')
          .where('tenantId', '==', t.id)
          .where('month', '==', month)
          .limit(1)
          .get();
        return { ...t, hasPaidThisMonth: !paySnap.empty };
      })
    );
    res.json(out);
  } catch (err) {
    console.error('[tenants:list]', err);
    res.status(500).json({ error: 'Failed to load tenants' });
  }
});

app.get('/api/tenants/:id', authenticate, async (req, res) => {
  try {
    const id = req.params.id;
    const snap = await db.collection('tenants').doc(id).get();
    if (!snap.exists || snap.data().landlordId !== req.landlordId || snap.data().archived) {
      return res.status(404).json({ error: 'Not found' });
    }
    res.json({ id: snap.id, ...snap.data() });
  } catch (e) {
    res.status(500).json({ error: 'Failed to load tenant' });
  }
});

// Update tenant (move property / edit fields)
app.patch('/api/tenants/:id', authenticate, enforceIdempotency, async (req, res) => {
  try {
    const id = req.params.id;
    const ref = db.collection('tenants').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Not found' });
    const t = snap.data();
    if (t.landlordId !== req.landlordId) return res.status(403).json({ error: 'Forbidden' });

    let propertyId = reqStr(req.body.propertyId || t.propertyId);
    if (propertyId !== t.propertyId) {
      const propDoc = await db.collection('properties').doc(propertyId).get();
      if (!propDoc.exists || propDoc.data().landlordId !== req.landlordId) {
        return res.status(400).json({ error: 'Invalid propertyId' });
      }
    }

    const up = {
      propertyId,
      fullName: reqStr(req.body.fullName || t.fullName),
      email: reqStr(req.body.email || t.email),
      whatsapp: reqStr(req.body.whatsapp ?? t.whatsapp ?? ''),
      rentAmount: numOr(req.body.rentAmount, t.rentAmount || 0),
      dueDayBase: normalizeBase(req.body.dueDayBase ?? t.dueDayBase),
      note: reqStr(req.body.note ?? t.note ?? ''),
      avatarUrl: reqStr(req.body.avatarUrl ?? t.avatarUrl ?? ''),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    await ref.update(up);
    res.json({ ok: true });
  } catch (e) {
    console.error('[tenants:update]', e);
    res.status(500).json({ error: 'Failed to update tenant' });
  }
});

// Archive tenant (soft delete)
app.delete('/api/tenants/:id', authenticate, enforceIdempotency, async (req, res) => {
  try {
    const id = req.params.id;
    const ref = db.collection('tenants').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Not found' });
    if (snap.data().landlordId !== req.landlordId) return res.status(403).json({ error: 'Forbidden' });

    await ref.update({ archived: true, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    res.json({ ok: true });
  } catch (e) {
    console.error('[tenants:archive]', e);
    res.status(500).json({ error: 'Failed to archive tenant' });
  }
});

// ==================================================================
// Payments + Receipts
// ==================================================================
app.get('/api/payments', authenticate, async (req, res) => {
  try {
    // Optional filters: tenantId, propertyId, month
    let q = db.collection('payments').where('landlordId', '==', req.landlordId);
    if (req.query.tenantId)   q = q.where('tenantId', '==', reqStr(req.query.tenantId));
    if (req.query.propertyId) q = q.where('propertyId', '==', reqStr(req.query.propertyId));
    if (req.query.month)      q = q.where('month', '==', reqStr(req.query.month));

    const snap = await q.get();

    // Normalize paymentDate -> 'YYYY-MM-DD' for the modal (avoids "Invalid Date")
  const out = snap.docs.map((d) => {
  const p = d.data();
  const dtRaw = p.paymentDate?.toDate?.() || p.paymentDate || null;
  const dtIso = dtRaw ? new Date(dtRaw).toISOString().slice(0, 10) : null; // YYYY-MM-DD
  return {
    id: d.id,
    landlordId: p.landlordId,
    propertyId: p.propertyId,
    tenantId: p.tenantId,
    month: p.month,
    amount: Number(p.amount || 0),
    paymentDate: dtIso,
    status: p.status || 'paid',
  };
});


    res.json(out);
  } catch (e) {
    console.error('[payments:list]', e);
    res.status(500).json({ error: 'Failed to list payments' });
  }
});

app.post('/api/payments/mark-paid', authenticate, enforceIdempotency, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.tenantIds) ? req.body.tenantIds : [];
    if (!ids.length) return res.status(400).json({ error: 'tenantIds required' });

    const paymentDate = req.body.paymentDate ? new Date(req.body.paymentDate) : now();
    const month = reqStr(req.body.month) || yyyyMm(paymentDate);

    let updated = 0;
    for (const tenantId of ids) {
      const tDoc = await db.collection('tenants').doc(tenantId).get();
      if (!tDoc.exists) continue;
      const t = tDoc.data();
      if (t.landlordId !== req.landlordId || t.archived) continue;

      const amount = numOr(req.body.amount, t.rentAmount || 0);

      const existing = await db
        .collection('payments')
        .where('tenantId', '==', tenantId)
        .where('month', '==', month)
        .limit(1)
        .get();

      if (existing.empty) {
        await db.collection('payments').add({
          landlordId: req.landlordId,
          propertyId: t.propertyId,
          tenantId,
          amount,
          paymentDate: admin.firestore.Timestamp.fromDate(paymentDate),
          month,
          status: 'paid',
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      // Fetch property name for email context
      let propertyName = '';
      try {
        const pdoc = await db.collection('properties').doc(t.propertyId).get();
        if (pdoc.exists) propertyName = pdoc.data().name || '';
      } catch {}

      await sendReceiptEmail(t.email, t.fullName, amount, paymentDate, month, {
        propertyName,
        tenantNote: t.note || '',
      }).catch((e) => console.error('[email:receipt]', e?.message));
      updated++;
    }

    res.json({ ok: true, updated });
  } catch (err) {
    console.error('[payments:mark-paid]', err);
    res.status(500).json({ error: 'Failed to mark paid' });
  }
});

// Professional Receipt Email
async function sendReceiptEmail(email, name, amount, date, month, opts = {}) {
  if (!EMAIL_USER && !EMAIL_FROM) return; // allow running without SMTP in dev

  const prettyDate = new Intl.DateTimeFormat('en-UG', { dateStyle: 'medium', timeZone: TZ }).format(date);
  const receiptNo  = `ZR-${month.replace('-', '')}-${Date.now().toString().slice(-6)}`;
  const propertyName = opts.propertyName || '';
  const tenantNote   = opts.tenantNote   || '';

  const title     = `${BRAND_NAME} • Payment Receipt — ${month}`;
  const preheader = `Payment received: ${UGX(amount)} for ${month}. Thank you.`;

  const detailRows = `
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse">
      <tr><td style="padding:10px 0;color:#6b7280;width:160px">Receipt No.</td><td style="padding:10px 0;font-weight:600">${receiptNo}</td></tr>
      <tr><td colspan="2" class="divider" style="height:1px;background:#eef1f5"></td></tr>
      <tr><td style="padding:10px 0;color:#6b7280">Month</td><td style="padding:10px 0;font-weight:600">${month}</td></tr>
      <tr><td colspan="2" class="divider" style="height:1px;background:#eef1f5"></td></tr>
      <tr><td style="padding:10px 0;color:#6b7280">Amount</td><td style="padding:10px 0;font-weight:700;color:${BRAND_COLOR}">${UGX(amount)}</td></tr>
      <tr><td colspan="2" class="divider" style="height:1px;background:#eef1f5"></td></tr>
      <tr><td style="padding:10px 0;color:#6b7280">Payment Date</td><td style="padding:10px 0;">${prettyDate}</td></tr>
      ${propertyName ? `
      <tr><td colspan="2" class="divider" style="height:1px;background:#eef1f5"></td></tr>
      <tr><td style="padding:10px 0;color:#6b7280">Property</td><td style="padding:10px 0;">${propertyName}</td></tr>` : ``}
    </table>`;

  const bodyHtml = `
    <h1 style="margin:0 0 6px 0;font-size:20px">Payment Receipt</h1>
    <p style="margin:6px 0 16px 0;color:#374151">Hello ${name},</p>
    <p style="margin:0 0 12px 0;color:#111">
      Thank you for your prompt payment. This email confirms that we have received your rent for <strong>${month}</strong>.
      Please retain this receipt for your records. If anything looks incorrect, reply to this email and our team will assist you.
    </p>
    ${detailRows}
    ${tenantNote ? `<p style="margin:16px 0 0 0;color:#374151"><em>Note on your account:</em> ${tenantNote}</p>` : ``}
    <p style="margin:18px 0 0 0;color:#111">
      We appreciate your tenancy and the trust you place in <strong>${BRAND_NAME}</strong>.
    </p>
    <p style="margin:4px 0 0 0;color:#6b7280;font-size:13px">
      This is an automated confirmation from ${BRAND_NAME}. For any questions, contact us at
      ${SUPPORT_EMAIL ? `<a href="mailto:${SUPPORT_EMAIL}" style="color:${BRAND_COLOR};text-decoration:none">${SUPPORT_EMAIL}</a>` : 'our support contacts'}.
    </p>
  `;

  const html = emailShell({ preheader, title, bodyHtml });
  const text = [
    `Payment Receipt — ${BRAND_NAME}`,
    ``,
    `Tenant: ${name}`,
    propertyName ? `Property: ${propertyName}` : ``,
    `Month: ${month}`,
    `Amount: ${UGX(amount)}`,
    `Payment Date: ${prettyDate}`,
    `Receipt No.: ${receiptNo}`,
    ``,
    `Thank you for your payment. Please keep this message for your records.`,
    SUPPORT_EMAIL ? `Support: ${SUPPORT_EMAIL}` : ``,
    SUPPORT_PHONE ? `Phone: ${SUPPORT_PHONE}` : ``,
  ].filter(Boolean).join('\n');

  await transporter.sendMail({
    from: EMAIL_FROM,
    to: email,
    replyTo: SUPPORT_EMAIL || undefined,
    subject: `Payment Receipt – ${month} | ${BRAND_NAME}`,
    html,
    text,
  });
}

// List my invoices (optionally ?month=YYYY-MM or ?limit=1)
app.get('/api/billing/invoices', authenticate, async (req, res) => {
  try {
    let q = db.collection('invoices').where('landlordId','==',req.landlordId).orderBy('issuedAt','desc');
    if (req.query.month) q = q.where('month','==',reqStr(req.query.month));
    if (req.query.limit) q = q.limit(Number(req.query.limit));
    const snap = await q.get();
    res.json(snap.docs.map(d => {
      const x = d.data();
      return {
        id: d.id,
        month: x.month,
        baseAmountUGX: Number(x.baseAmountUGX||0),
        amountUGX: Number(x.amountUGX||0),
        rate: Number(x.rate||BILLING_RATE),
        status: x.status,
        issuedAt: x.issuedAt?.toDate?.() || x.issuedAt || null,
        dueAt: x.dueAt?.toDate?.() || x.dueAt || null,
        reference: x.reference || null,
        paidAt: x.paidAt?.toDate?.() || x.paidAt || null,
      };
    }));
  } catch (e) {
    console.error('[invoices:list]', e);
    res.status(500).json({ error: 'Failed to list invoices' });
  }
});

// Mark an invoice as paid (manual/offline). Body: { reference?: string }
app.post('/api/billing/invoices/:id/mark-paid', authenticate, enforceIdempotency, async (req, res) => {
  try {
    const id = req.params.id;
    const ref = db.collection('invoices').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Not found' });
    if (snap.data().landlordId !== req.landlordId) return res.status(403).json({ error: 'Forbidden' });

    await ref.set({
      status: 'paid',
      reference: reqStr(req.body.reference || ''),
      paidAt: admin.firestore.Timestamp.fromDate(now()),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    // restore access if suspended
    await db.collection('landlords').doc(req.landlordId).set({
      subscriptionStatus: 'active',
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    res.json({ ok: true });
  } catch (e) {
    console.error('[invoices:mark-paid]', e);
    res.status(500).json({ error: 'Failed to mark invoice paid' });
  }
});


// ==================================================================
// Reminders
// ==================================================================
app.get('/api/reminders/logs', authenticate, async (req, res) => {
  try {
    let q = db.collection('reminder_logs').where('landlordId', '==', req.landlordId);
    if (req.query.tenantId) q = q.where('tenantId', '==', reqStr(req.query.tenantId));
    if (req.query.month)    q = q.where('month', '==', reqStr(req.query.month));
    const snap = await q.orderBy('when', 'desc').limit(250).get();
    res.json(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  } catch (e) {
    console.error('[reminders:logs]', e);
    res.status(500).json({ error: 'Failed to list reminder logs' });
  }
});


app.post('/api/reminders/send', authenticate, enforceIdempotency, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.tenantIds) ? req.body.tenantIds : [];
    if (!ids.length) return res.status(400).json({ error: 'tenantIds required' });

    let sent = 0;
    const refDate = now();
    const month = yyyyMm(refDate);

    for (const tenantId of ids) {
      const tDoc = await db.collection('tenants').doc(tenantId).get();
      if (!tDoc.exists) continue;
      const t = tDoc.data();
      if (t.landlordId !== req.landlordId || t.archived) continue;

      // skip if already paid this month
      const paidSnap = await db
        .collection('payments')
        .where('tenantId', '==', tenantId)
        .where('month', '==', month)
        .limit(1)
        .get();
      if (!paidSnap.empty) continue;

      // window (match cron): pre-due (3..5 days before), on-due (0), post-due (<=14 days)
      const due   = computeDueDateForTenant(t, refDate);
      const flags = shouldSendReminder(refDate, due);
      if (!flags.ok) continue;

      // anti-spam: <24h since last reminder this month
      const last = await db.collection('reminder_logs')
        .where('tenantId', '==', tenantId)
        .where('month', '==', month)
        .orderBy('when', 'desc')
        .limit(1)
        .get();
      const lastWhen = last.empty ? null : (last.docs[0].data().when?.toDate?.() || last.docs[0].data().when || null);
      if (lastWhen && (Date.now() - new Date(lastWhen).getTime()) < 24*60*60*1000) {
        continue;
      }

      // fetch property name for email context
      let propertyName = '';
      try {
        const pdoc = await db.collection('properties').doc(t.propertyId).get();
        if (pdoc.exists) propertyName = pdoc.data().name || '';
      } catch {}

      // ⬅️ ACTUALLY SEND THE EMAIL
      await sendReminderEmail(
        t.email,
        t.fullName,
        t.rentAmount,
        due,
        { preDue: flags.preDue, onDue: flags.onDue, postDue: flags.postDue },
        { month, propertyName }
      ).catch((e) => console.error('[email:reminder]', e?.message));

      // log after sending
      await db.collection('reminder_logs').add({
        landlordId: req.landlordId,
        tenantId,
        month,
        when: admin.firestore.FieldValue.serverTimestamp(),
        reason: flags.preDue ? 'predue' : flags.onDue ? 'due' : 'overdue',
        channel: 'email',
        auto: false,
      });

      sent++;
    }
    res.json({ ok: true, sent });
  } catch (err) {
    console.error('[reminders:send]', err);
    res.status(500).json({ error: 'Failed to send reminders' });
  }
});



// Professional Reminder Email
async function sendReminderEmail(email, name, amount, dueDate, flags, opts = {}) {
  if (!EMAIL_USER && !EMAIL_FROM) return; // allow running without SMTP in dev

  const month = opts.month || `${dueDate.getFullYear()}-${String(dueDate.getMonth() + 1).padStart(2, '0')}`;
  const propertyName = opts.propertyName || '';
  const dueStr = new Intl.DateTimeFormat('en-UG', { dateStyle: 'medium', timeZone: TZ }).format(dueDate);

  const statusLabel = flags?.postDue ? 'Overdue Notice'
                    : flags?.onDue   ? 'Due Today'
                    : 'Upcoming Due';

  const title     = `${BRAND_NAME} • Rent ${statusLabel} — ${month}`;
  const preheader =
    flags?.postDue
      ? `Your rent for ${month} is overdue. Please settle ${UGX(amount)} at your earliest convenience.`
      : flags?.onDue
      ? `Your rent for ${month} is due today (${dueStr}). Amount: ${UGX(amount)}.`
      : `Reminder: your rent for ${month} is due on ${dueStr}. Amount: ${UGX(amount)}.`;

  const opening = flags?.postDue
    ? `We hope you are well. Our records indicate that your rent for <strong>${month}</strong> is now <strong>overdue</strong>.`
    : flags?.onDue
    ? `This is a friendly reminder that your rent for <strong>${month}</strong> is <strong>due today</strong>.`
    : `This is a courtesy reminder that your rent for <strong>${month}</strong> will be due on <strong>${dueStr}</strong>.`;

  const guidance = flags?.postDue
    ? `To avoid additional reminders or late fees where applicable, kindly arrange settlement of <strong>${UGX(amount)}</strong> as soon as possible.`
    : `Kindly arrange payment of <strong>${UGX(amount)}</strong> by the due date.`;

  const bodyHtml = `
    <h1 style="margin:0 0 6px 0;font-size:20px">Rent ${statusLabel}</h1>
    <p style="margin:6px 0 8px 0;color:#374151">Hello ${name},</p>
    <p style="margin:0 0 10px 0;color:#111">${opening}</p>
    ${propertyName ? `<p style="margin:0 0 10px 0;color:#111"><strong>Property:</strong> ${propertyName}</p>` : ``}
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:8px 0 12px 0">
      <tr><td style="padding:10px 0;color:#6b7280;width:160px">Month</td><td style="padding:10px 0;font-weight:600">${month}</td></tr>
      <tr><td colspan="2" class="divider" style="height:1px;background:#eef1f5"></td></tr>
      <tr><td style="padding:10px 0;color:#6b7280">Amount Due</td><td style="padding:10px 0;font-weight:700;color:${BRAND_COLOR}">${UGX(amount)}</td></tr>
      <tr><td colspan="2" class="divider" style="height:1px;background:#eef1f5"></td></tr>
      <tr><td style="padding:10px 0;color:#6b7280">Due Date</td><td style="padding:10px 0;">${dueStr}</td></tr>
    </table>
    <p style="margin:0 0 10px 0;color:#111">${guidance}</p>
    <ul style="margin:10px 0 0 18px;color:#374151;padding:0">
      <li>Please include your <strong>full name</strong> and <strong>unit/property reference</strong> in the payment note.</li>
      <li>After payment, you will receive a formal receipt from <strong>${BRAND_NAME}</strong>.</li>
      <li>If you have already paid, kindly disregard this reminder or reply to confirm so we can update our records.</li>
    </ul>
    <p style="margin:16px 0 0 0;color:#374151">
      If you are experiencing any difficulties, please contact us — we’re happy to help.
    </p>
    <p class="muted" style="margin:8px 0 0 0;color:#6b7280;font-size:13px">
      Need assistance? ${SUPPORT_EMAIL ? `Email <a href="mailto:${SUPPORT_EMAIL}" style="color:${BRAND_COLOR};text-decoration:none">${SUPPORT_EMAIL}</a>` : ''}${SUPPORT_PHONE ? ` or call ${SUPPORT_PHONE}` : ''}.
    </p>
  `;

  const html = emailShell({ preheader, title, bodyHtml });
  const text = [
    `Rent ${statusLabel} — ${BRAND_NAME}`,
    ``,
    `Hello ${name},`,
    propertyName ? `Property: ${propertyName}` : ``,
    `Month: ${month}`,
    `Amount Due: ${UGX(amount)}`,
    `Due Date: ${dueStr}`,
    ``,
    flags?.postDue ? `Your rent is overdue. Please settle as soon as possible.` :
    flags?.onDue   ? `Your rent is due today.` :
                      `Your rent is upcoming.`,
    `Include your full name and unit/property reference with payment.`,
    SUPPORT_EMAIL ? `Support: ${SUPPORT_EMAIL}` : ``,
    SUPPORT_PHONE ? `Phone: ${SUPPORT_PHONE}` : ``,
  ].filter(Boolean).join('\n');

  await transporter.sendMail({
    from: EMAIL_FROM,
    to: email,
    replyTo: SUPPORT_EMAIL || undefined,
    subject: `Rent ${statusLabel} – ${month} | ${BRAND_NAME}`,
    html,
    text,
  });
}

// ==================================================================
// Stats / Leaderboard / Calendar (for dashboard widgets)
// ==================================================================
app.get('/api/stats', authenticate, async (req, res) => {
  try {
    const month   = reqStr(req.query.month) || yyyyMm(now());
    const months6 = lastNMonths(6, now());

    const [tSnap, pSnap] = await Promise.all([
      db.collection('tenants').where('landlordId', '==', req.landlordId).where('archived', '==', false).get(),
      db.collection('properties').where('landlordId', '==', req.landlordId).where('archived', '==', false).get(),
    ]);
    const tenants    = tSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const properties = pSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

    // Payments for current month (fast paid/unpaid)
    const paySnapThis = await db
      .collection('payments')
      .where('landlordId', '==', req.landlordId)
      .where('month', '==', month)
      .get();
    const paidSetThis = new Set(paySnapThis.docs.map((d) => d.data().tenantId));

    // Payments for last 6 months (reliability)
    const paidMapCounts = new Map(); // tenantId -> count over last 6 months
    for (const m of months6) {
      const sn = await db
        .collection('payments')
        .where('landlordId', '==', req.landlordId)
        .where('month', '==', m)
        .get();
      sn.docs.forEach((d) => {
        const tId = d.data().tenantId;
        paidMapCounts.set(tId, (paidMapCounts.get(tId) || 0) + 1);
      });
    }

    // KPIs + calendar + leaderboard
    let expected = 0;
    let collected = 0;
    let overdue = 0;
    let upcoming = 0;
    let paid = 0;

    const calendar = {}; // { day (1..31): { due, paid, unpaid } }
    const today = now();

    const leaderboard = tenants.map((t) => {
      const amt = Number(t.rentAmount || 0);
      expected += amt;

      const dueDate = computeDueDateForMonth(t, month);
      const isPaid  = paidSetThis.has(t.id);

      if (isPaid) {
        collected += amt;
        paid += 1;
      } else {
        const diff = daysBetween(today, dueDate);
        if (diff < 0) overdue += 1;
        else if (diff === 0 || diff <= 5) upcoming += 1;
      }

      const day = dueDate.getDate();
      calendar[day] = calendar[day] || { due: 0, paid: 0, unpaid: 0 };
      calendar[day].due += 1;
      calendar[day][isPaid ? 'paid' : 'unpaid'] += 1;

      const count6 = paidMapCounts.get(t.id) || 0;
      const reliability = count6 / months6.length; // 0..1
      const lastPaid =
        Array.from(paySnapThis.docs)
          .filter((d) => d.data().tenantId === t.id)
          .map((d) => d.data().paymentDate?.toDate?.() || d.data().paymentDate)
          .sort((a, b) => new Date(b) - new Date(a))[0] || null;

      const dueDiffDays = daysBetween(today, dueDate); // >0 before due; <0 overdue days
      return {
        tenantId: t.id,
        fullName: t.fullName,
        email: t.email,
        propertyId: t.propertyId,
        rentAmount: amt,
        monthDueDate: dueDate,
        monthPaid: isPaid,
        daysFromDue: dueDiffDays,
        reliability, // 0..1 (green if high)
        lastPaidAt: lastPaid,
      };
    });

    // Sort leaderboard (best → worst)
    leaderboard.sort((a, b) => {
      if (b.reliability !== a.reliability) return b.reliability - a.reliability;
      return Math.abs(a.daysFromDue) - Math.abs(b.daysFromDue);
    });

    res.json({
      month,
      kpi: {
        expected,
        collected,
        overdue,
        upcoming,
        paid,
        properties: properties.length,
        tenants: tenants.length
      },
      calendar,    // { "1": {due,paid,unpaid}, ... }
      leaderboard, // array with reliability + this-month status
    });
  } catch (e) {
    console.error('[stats]', e);
    res.status(500).json({ error: 'Failed to compute stats' });
  }
});

// ==================================================================
// CSV Exports (tenants and payments)
// ==================================================================
function csvRow(cells) {
  return cells
    .map((c) => {
      const s = String(c ?? '');
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(',');
}

app.get('/api/export/tenants.csv', authenticate, async (req, res) => {
  try {
    const month = yyyyMm(now()); // fixed
    const snap = await db
      .collection('tenants')
      .where('landlordId', '==', req.landlordId)
      .where('archived', '==', false)
      .get();

    const rows = [[
      'Tenant', 'Email', 'WhatsApp', 'PropertyId', 'Rent (UGX)',
      'Due Base', 'Has Paid (this month)', 'Note'
    ]];

    for (const d of snap.docs) {
      const t = { id: d.id, ...d.data() };
      const paySnap = await db
        .collection('payments')
        .where('tenantId', '==', t.id)
        .where('month', '==', month)
        .limit(1)
        .get();
      rows.push([
        t.fullName,
        t.email,
        t.whatsapp || '',
        t.propertyId,
        Number(t.rentAmount || 0),
        t.dueDayBase,
        paySnap.empty ? 'no' : 'yes',
        t.note || ''
      ]);
    }

    const csv = rows.map(csvRow).join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="tenants_${month}.csv"`);
    res.send(csv);
  } catch (e) {
    console.error('[export tenants]', e);
    res.status(500).json({ error: 'Failed to export tenants' });
  }
});



app.get('/api/export/payments.csv', authenticate, async (req, res) => {
  try {
    let q = db.collection('payments').where('landlordId', '==', req.landlordId);
    if (req.query.month) q = q.where('month', '==', reqStr(req.query.month));
    const snap = await q.get();

    const rows = [[
      'TenantId',
      'PropertyId',
      'Month',
      'Amount (UGX)',
      'Payment Date',
      'Status'
    ]];

    for (const d of snap.docs) {
      const p = { id: d.id, ...d.data() };
      const dtRaw = p.paymentDate?.toDate?.() || p.paymentDate || null;
      const dtIso = dtRaw ? new Date(dtRaw).toISOString() : '';
      rows.push([
        p.tenantId,
        p.propertyId,
        p.month,
        Number(p.amount || 0),
        dtIso,
        p.status || 'paid',
      ]);
    }

    const csv = rows.map(csvRow).join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="payments.csv"`);
    res.send(csv);
  } catch (e) {
    console.error('[export payments]', e);
    res.status(500).json({ error: 'Failed to export payments' });
  }
});

// ==================================================================
// Admin Routes
// ==================================================================
// List landlords (with optional q filter). Paginates by email.
app.get('/api/admin/landlords', authenticate, requireAdmin, async (req, res) => {
  const limitN = Math.min(Number(req.query.limit) || 50, 200);
  const afterEmail = String(req.query.afterEmail || '');
  const qText = String(req.query.q || '').toLowerCase();

  let q = db.collection('landlords').orderBy('email').limit(limitN + 1);
  if (afterEmail) q = q.startAfter(afterEmail);

  let snap = await q.get();
  let docs = snap.docs;

  if (qText) {
    // simple client-side contains filter (fine for 50-200 rows per page)
    docs = docs.filter(d => (d.data().email || '').toLowerCase().includes(qText));
  }

  const items = await Promise.all(docs.slice(0, limitN).map(async (d) => {
    const x = d.data();
    let openInvoices = 0;
    try {
      const inv = await db.collection('invoices')
        .where('landlordId', '==', d.id)
        .where('status', 'in', ['open', 'overdue'])
        .get();
      openInvoices = inv.size;
    } catch {}
    return {
      uid: d.id,
      email: x.email || '',
      subscriptionStatus: x.subscriptionStatus || 'trial',
      acceptedTermsVersion: x.acceptedTermsVersion || null,
      trialEndsAt: x.trialEndsAt?.toDate?.() || null,
      createdAt: x.createdAt?.toDate?.() || null,
      openInvoices,
    };
  }));

  const next = docs.length > limitN ? { afterEmail: docs[limitN - 1].data().email } : null;
  res.json({ items, next });
});

// Backfill landlords from Firebase Auth (skips ADMIN_EMAILS)
app.post('/api/admin/landlords/backfill', authenticate, requireAdmin, async (_req, res) => {
  try {
    let nextPageToken;
    let created = 0;
    do {
      const r = await auth.listUsers(1000, nextPageToken);
      for (const u of r.users) {
        const email = (u.email || '').toLowerCase();
        if (!email || ADMIN_EMAILS.includes(email)) continue;

        const ref = db.collection('landlords').doc(u.uid);
        const snap = await ref.get();
        if (!snap.exists) {
          await ref.set({
            email,
            subscriptionStatus: 'trial',
            createdAt: admin.firestore.Timestamp.fromDate(
              new Date(u.metadata?.creationTime || Date.now())
            ),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          }, { merge: true });
          created++;
        }
      }
      nextPageToken = r.pageToken;
    } while (nextPageToken);
    res.json({ ok: true, created });
  } catch (e) {
    console.error('[backfill]', e?.message);
    res.status(500).json({ error: 'failed_backfill' });
  }
});


// Quick check: am I an admin?
app.get('/api/admin/whoami', authenticate, requireAdmin, (req, res) => {
  res.json({ ok: true, uid: req.landlordId, email: req.account?.email || '' });
});

// Find landlord by email (exact match)
app.get('/api/admin/landlords/search', authenticate, requireAdmin, async (req, res) => {
  const email = String(req.query.email || '').trim().toLowerCase();
  if (!email) return res.status(400).json({ error: 'email required' });

  // Try Firestore first
  let q = await db.collection('landlords').where('email', '==', email).limit(1).get();

  // If not found, try Firebase Auth and create the landlord doc
  if (q.empty) {
    try {
      const u = await auth.getUserByEmail(email);
      await db.collection('landlords').doc(u.uid).set({
        email,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        subscriptionStatus: 'trial',
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });

      q = await db.collection('landlords').where('email', '==', email).limit(1).get();
    } catch {
      // user doesn't exist in auth either
    }
  }

  if (q.empty) return res.json({ found: false });

  const d = q.docs[0];
  const x = d.data();
  res.json({
    found: true,
    landlord: {
      uid: d.id,
      email: x.email || '',
      subscriptionStatus: x.subscriptionStatus || 'trial',
      acceptedTermsVersion: x.acceptedTermsVersion || null,
      trialEndsAt: x.trialEndsAt?.toDate?.() || null,
      createdAt: x.createdAt?.toDate?.() || null,
    }
  });
});


// List invoices for a landlord
app.get('/api/admin/invoices', authenticate, requireAdmin, async (req, res) => {
  const uid = String(req.query.uid || '').trim();
  if (!uid) return res.status(400).json({ error: 'uid required' });

  const snap = await db.collection('invoices')
    .where('landlordId', '==', uid)
    .orderBy('issuedAt', 'desc')
    .limit(50)
    .get();

  res.json(snap.docs.map(d => {
    const x = d.data();
    return {
      id: d.id,
      month: x.month,
      baseAmountUGX: Number(x.baseAmountUGX || 0),
      amountUGX: Number(x.amountUGX || 0),
      rate: Number(x.rate || BILLING_RATE),
      status: x.status,
      issuedAt: x.issuedAt?.toDate?.() || null,
      dueAt: x.dueAt?.toDate?.() || null,
      reference: x.reference || null,
      paidAt: x.paidAt?.toDate?.() || null,
    };
  }));
});

// Change landlord subscription status: 'trial' | 'active' | 'suspended'
app.post('/api/admin/landlords/:uid/set-status', authenticate, requireAdmin, async (req, res) => {
  const uid = req.params.uid;
  const status = String(req.body?.status || '').trim();
  if (!['trial', 'active', 'suspended'].includes(status))
    return res.status(400).json({ error: 'bad status' });

  await db.collection('landlords').doc(uid).set({
    subscriptionStatus: status,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });

  res.json({ ok: true });
});

// Issue an invoice manually (month like '2025-07')
app.post('/api/admin/invoices/issue', authenticate, requireAdmin, async (req, res) => {
  const uid = String(req.body?.uid || '').trim();
  const month = String(req.body?.month || '').trim(); // YYYY-MM
  if (!uid) return res.status(400).json({ error: 'uid required' });

  const l = await db.collection('landlords').doc(uid).get();
  if (!l.exists) return res.status(404).json({ error: 'landlord not found' });

  const inv = await ensureInvoiceForMonth({ id: uid, ...l.data() }, month || yyyyMm(new Date(Date.now() - 28*864e5)));
  res.json({ ok: true, invoice: inv });
});

// Mark an invoice status: 'paid' | 'open' | 'overdue'
app.post('/api/admin/invoices/:id/mark', authenticate, requireAdmin, async (req, res) => {
  const id = req.params.id;
  const status = String(req.body?.status || '').trim();
  const reference = String(req.body?.reference || '').trim();

  if (!['paid', 'open', 'overdue'].includes(status))
    return res.status(400).json({ error: 'bad status' });

  const patch = {
    status,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (status === 'paid') {
    patch.paidAt = admin.firestore.Timestamp.fromDate(new Date());
    patch.reference = reference || 'manual-admin';
  } else {
    patch.paidAt = null;
    patch.reference = reference || '';
  }
  await db.collection('invoices').doc(id).set(patch, { merge: true });
  res.json({ ok: true });
});

// ==================================================================
// Scheduler (invoicing)
// ==================================================================
const CRON_INVOICING = process.env.CRON_INVOICING || '15 8 * * *'; // daily 08:15 EAT
if (String(process.env.DISABLE_CRON || 'false') !== 'true') {
  cron.schedule(
    CRON_INVOICING,
    async () => {
      try {
        console.log(`[invoice scheduler] ${new Date().toISOString()} (${TZ})`);

        // all landlords who have accepted terms
        const lSnap = await db.collection('landlords')
          .where('acceptedTermsVersion','==',TERMS_VERSION).get();

        const today = new Date();
        const isFirstDay = today.getDate() === 1;
        const prev = new Date(today.getFullYear(), today.getMonth()-1, 1);
        const prevMonthStr = yyyymm(prev);

        for (const lDoc of lSnap.docs) {
          const landlord = { id: lDoc.id, ...lDoc.data() };

          // create previous-month invoice on the 1st if missing
          if (isFirstDay) {
            await ensureInvoiceForMonth(landlord, prevMonthStr);
          }

          // mark overdue if past due date and still open
          const q = await db.collection('invoices')
            .where('landlordId','==', landlord.id)
            .where('status','==','open').get();
          for (const d of q.docs) {
            const inv = d.data();
            const due = inv.dueAt?.toDate?.() || inv.dueAt;
            if (due && now() > new Date(due)) {
              await d.ref.set({ status: 'overdue', updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
            }
          }
        }
      } catch (err) {
        console.error('[invoice scheduler]', err?.message || err);
      }
    },
    { timezone: TZ }
  );
}

// ==================================================================
// Scheduler (auto reminders)
// ==================================================================
const CRON_EXPR = process.env.CRON_SCHEDULE || '*/10 * * * *'; // dev: every 10 minutes
if (String(process.env.DISABLE_CRON || 'false') !== 'true') {
  cron.schedule(
    CRON_EXPR,
    async () => {
      try {
        console.log(`[scheduler] ${new Date().toISOString()} (${TZ})`);
        const month = yyyyMm(now());
        const tSnap = await db.collection('tenants').where('archived', '==', false).get();

        for (const tDoc of tSnap.docs) {
          const t = { id: tDoc.id, ...tDoc.data() };
          if (!t.landlordId) continue;

          const paySnap = await db
            .collection('payments')
            .where('tenantId', '==', t.id)
            .where('month', '==', month)
            .limit(1)
            .get();
          if (!paySnap.empty) continue;

          const today = now();
          const due = computeDueDateForTenant(t, today);
          const diff = daysBetween(today, due);
          const preDue = diff >= 3 && diff <= 5;
          const onDue = diff === 0;
          const postDue = diff < 0 && Math.abs(diff) <= 14; // send daily up to 14 days overdue


          if (preDue || onDue || postDue) {
  // anti-spam: skip if a reminder for this tenant+month was sent in the last 24h
  const last = await db.collection('reminder_logs')
    .where('tenantId', '==', t.id)
    .where('month', '==', month)
    .orderBy('when', 'desc')
    .limit(1)
    .get();
  const lastWhen = last.empty ? null : (last.docs[0].data().when?.toDate?.() || last.docs[0].data().when || null);
  if (lastWhen && (Date.now() - new Date(lastWhen).getTime()) < 24*60*60*1000) {
    continue; // sent <24h ago — skip
  }

  let propertyName = '';
  try {
    const pdoc = await db.collection('properties').doc(t.propertyId).get();
    if (pdoc.exists) propertyName = pdoc.data().name || '';
  } catch {}


            await sendReminderEmail(t.email, t.fullName, t.rentAmount, due, { preDue, onDue, postDue }, {
              month,
              propertyName
            }).catch(() => {});
            await db.collection('reminder_logs').add({
              landlordId: t.landlordId,
              tenantId: t.id,
              month,
              when: admin.firestore.FieldValue.serverTimestamp(),
              reason: preDue ? 'predue' : onDue ? 'due' : 'overdue',
              channel: 'email',
              auto: true,
            });
          }
        }
      } catch (err) {
        console.error('[scheduler]', err?.message);
      }
    },
    { timezone: TZ }
  );
} else {
  console.log('[scheduler] disabled via DISABLE_CRON=true');
}

// ==================================================================
// Start server
// ==================================================================
const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => {
  console.log(`${BRAND_NAME} API listening on http://localhost:${PORT}`);
});

// ==================================================================
// Suggested env (.env) — optional but recommended branding
// ==================================================================
// BRAND_NAME=Zimba Rent
// BRAND_URL=https://zimba.example
// BRAND_COLOR=#153e75
// BRAND_ACCENT=#f6ad1b
// BRAND_LOGO_URL=https://yourcdn/logo.png
// SUPPORT_EMAIL=support@zimba.example
// SUPPORT_PHONE=+256 7XX XXX XXX
// COMPANY_ADDRESS=Plot 12, Kira Rd, Kampala
// DEV_BYPASS_AUTH=true
// DEV_BYPASS_UID=demo-landlord
// CRON_SCHEDULE=*/10 * * * *
// DISABLE_CRON=false

const express = require('express');
const path = require('path');
const https = require('https');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const db = require('./db'); // storage backend: PostgreSQL (DATABASE_URL) or JSON files
const { Client } = require('@gradio/client');

const app = express();
const PORT = process.env.PORT || 3000;

// Optional: Hugging Face token for higher-quality SDXL (free token at huggingface.co/settings/tokens)
const HF_TOKEN = process.env.HF_TOKEN || '';
// Cloudflare Workers AI (free daily quota) — account id + API token from dash.cloudflare.com
const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID || '';
const CF_API_TOKEN = process.env.CF_API_TOKEN || '';
// SiliconFlow API keys (comma-separated) for real AI video via Wan 2.2.
// Multiple keys rotate automatically; exhausted keys are skipped.
const SILICONFLOW_KEYS = (process.env.SILICONFLOW_KEYS || '').split(',').map(k => k.trim()).filter(Boolean);
let sfKeyIndex = 0;
// NovAI ($0/video forever via cogvideox-flash) — priority 2
const NOVAI_API_KEY = process.env.NOVAI_API_KEY || '';
// Agnes AI ($0/sec limited time via agnes-video-2.5-flash) — priority 1 (use before offer ends)
const AGNES_API_KEY = process.env.AGNES_API_KEY || '';

app.use(express.json({ limit: '50mb' })); // 50mb: camera photos as base64 data URLs can be 10MB+; per-route limits still apply below
app.use(express.static(path.join(__dirname, 'public')));

/* ------------------------------------------------------------------ */
/* Public content pages — crawlable, server-rendered (AdSense-ready).    */
/* About / Contact / Privacy / Terms + Blog with original articles.     */
/* ------------------------------------------------------------------ */
const PAGES_DIR = path.join(__dirname, 'public', 'pages');
['about', 'contact', 'privacy', 'terms', 'tools', 'ai-image-generator', 'ai-video-generator', 'talking-photo', 'ai-tutor', 'app-builder', 'gallery'].forEach((p) => {
  app.get('/' + p, (req, res) => res.sendFile(path.join(PAGES_DIR, p + '.html')));
});
app.get('/blog', (req, res) => res.sendFile(path.join(PAGES_DIR, 'blog', 'index.html')));
const BLOG_SLUGS = new Set([
  'how-to-write-better-ai-image-prompts',
  'ai-video-generation-beginners-guide',
  'text-to-image-vs-image-to-image',
  'negative-prompts-explained',
  'photorealistic-ai-portraits-guide',
  'ai-product-photography-small-business',
  'who-owns-ai-generated-art',
  'how-ai-video-models-work',
  'ai-voiceover-talking-photo-guide',
  'aspect-ratio-composition-ai-images',
  'free-ai-image-generators-compared-2026',
  'monetizing-ai-content-youtube-2026',
  'how-much-does-ai-video-cost-2026',
  'faceless-youtube-channel-cost-2026',
  'free-ai-video-generators-compared-2026',
  'best-free-ai-background-removers-2026',
  'google-flow-ai-beginners-guide',
  'free-ai-music-generators-2026',
  'free-ai-image-generator-online-guide',
  'ai-tools-for-small-business-owners-2026',
  'ai-avatars-explained-guide',
  'ai-for-students-homework-help-guide',
  'ai-video-prompts-guide',
  'ai-art-styles-explained',
  'ai-wolf-short-387000-views-case-study',
]);
app.get('/blog/:slug', (req, res) => {
  if (!BLOG_SLUGS.has(req.params.slug)) return res.status(404).send('Article not found');
  res.sendFile(path.join(PAGES_DIR, 'blog', req.params.slug + '.html'));
});

/* ------------------------------------------------------------------ */
/* Auth — email + password accounts                                      */
/*                                                                     */
/* Passwords are hashed with PBKDF2 (SHA-512, 120k iterations, unique   */
/* salt per user). Plain passwords are never stored. Sessions are      */
/* random 256-bit bearer tokens stored with the user record.           */
/*                                                                     */
/* STORAGE: accounts live in the in-memory userStore and are persisted */
/* write-through by db.js — PostgreSQL when DATABASE_URL is set       */
/* (survives deploys/restarts), JSON files otherwise (ephemeral on    */
/* Render free tier).                                                  */
/* - No rate limiting on login/register (production needs it).         */
/* - No email verification (production should verify emails).          */
/* ------------------------------------------------------------------ */

const PBKDF2_ITER = 120000;
const TOKEN_BYTES = 32;

/* Populated by db.init() at boot (Postgres or JSON files). */
let userStore = { users: {} };
function saveUsers() { db.saveUsers(userStore); }

function normEmail(e) { return (e || '').toString().trim().toLowerCase(); }
function validEmail(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e); }

function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, s, PBKDF2_ITER, 64, 'sha512').toString('hex');
  return { salt: s, hash };
}
function verifyPassword(password, salt, hash) {
  try {
    const h = crypto.pbkdf2Sync(password, salt, PBKDF2_ITER, 64, 'sha512');
    const expected = Buffer.from(hash, 'hex');
    return h.length === expected.length && crypto.timingSafeEqual(h, expected);
  } catch (e) { return false; }
}
function newToken() { return crypto.randomBytes(TOKEN_BYTES).toString('hex'); }

/* ------------------------------------------------------------------ */
/* Referral program                                                     */
/*                                                                     */
/* Every account gets a unique 8-char referral code. A new user who    */
/* signs up with a valid code gives BOTH parties +5 image and +3       */
/* video bonus credits. Stats live on the user record in users.json.   */
/* Link format: https://ayaz-ai-studio.onrender.com/?ref=CODE          */
/* ------------------------------------------------------------------ */
const REFERRAL_BONUS_IMAGES = 5;
const REFERRAL_BONUS_VIDEOS = 3;

function newReferralCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no ambiguous chars
  let code = '';
  for (let i = 0; i < 8; i++) code += chars[crypto.randomInt(chars.length)];
  return code;
}

function uniqueReferralCode() {
  let code = newReferralCode();
  let guard = 0;
  while (guard++ < 50) {
    let taken = false;
    for (const email of Object.keys(userStore.users)) {
      if (userStore.users[email] && userStore.users[email].referralCode === code) { taken = true; break; }
    }
    if (!taken) return code;
    code = newReferralCode();
  }
  return code;
}

function findUserByReferralCode(code) {
  code = (code || '').toString().trim().toUpperCase();
  if (!code) return null;
  for (const email of Object.keys(userStore.users)) {
    const u = userStore.users[email];
    if (u && u.referralCode === code) return email;
  }
  return null;
}

function awardReferralBonus(email) {
  const rec = getUsage(email);
  rec.bonusImages = (rec.bonusImages || 0) + REFERRAL_BONUS_IMAGES;
  rec.bonusVideos = (rec.bonusVideos || 0) + REFERRAL_BONUS_VIDEOS;
  saveUsage();
}

/**
 * GET /api/referrals  (Authorization: Bearer <token>)
 * Returns the user's referral code, link, and stats.
 */
app.get('/api/referrals', requireAuth, (req, res) => {
  const email = req.authEmail;
  const u = userStore.users[email];
  if (!u) return res.status(404).json({ error: 'Account not found.' });
  if (!u.referralCode) {
    u.referralCode = uniqueReferralCode();
    saveUsers();
  }
  const base = (process.env.PUBLIC_URL || 'https://ayaz-ai-studio.onrender.com').replace(/\/$/, '');
  res.json({
    code: u.referralCode,
    link: base + '/?ref=' + u.referralCode,
    totalReferrals: u.referralCount || 0,
    creditsEarned: u.referralEarned || { images: 0, videos: 0 },
    bonus: { images: REFERRAL_BONUS_IMAGES, videos: REFERRAL_BONUS_VIDEOS },
  });
});

/** Find user record by bearer token (checks expiry: 30 days). */
function userByToken(token) {
  if (!token) return null;
  for (const email of Object.keys(userStore.users)) {
    const u = userStore.users[email];
    if (u && Array.isArray(u.tokens)) {
      const t = u.tokens.find((x) => x.token === token);
      if (t) {
        if (Date.now() - t.createdAt > 30 * 24 * 3600 * 1000) return null; // expired
        return { email, user: u };
      }
    }
  }
  return null;
}

/** Auth middleware. Sets req.authEmail or 401s. */
function requireAuth(req, res, next) {
  const hdr = req.headers.authorization || '';
  const m = hdr.match(/^Bearer\s+(\S+)$/i);
  const found = m && userByToken(m[1]);
  if (!found) {
    return res.status(401).json({ error: 'Please sign in first.', code: 'auth_required' });
  }
  req.authEmail = found.email;
  next();
}

/** Optional auth: sets req.authEmail when a valid token is present,
 *  otherwise leaves it null and lets the request continue as a guest. */
function optionalAuth(req, res, next) {
  const hdr = req.headers.authorization || '';
  const m = hdr.match(/^Bearer\s+(\S+)$/i);
  const found = m && userByToken(m[1]);
  req.authEmail = found ? found.email : null;
  next();
}

/* ------------------------------------------------------------------ */
/* Guest access (AdSense fix — tools must be usable without a login)    */
/*                                                                      */
/* Generation endpoints accept guests. Guests get a smaller daily       */
/* quota (3 images + 1 video) tracked per IP in the same usage store,   */
/* keyed "guest:<sha256(ip) prefix>" so no raw IPs are persisted.       */
/* Account users keep their normal quotas (6 images + 2 videos/day).    */
/* ------------------------------------------------------------------ */
const GUEST_DAILY_IMAGE_LIMIT = 3;
const GUEST_DAILY_VIDEO_LIMIT = 1;
const GUEST_KEY_PREFIX = 'guest:';

function isGuestKey(key) {
  return typeof key === 'string' && key.startsWith(GUEST_KEY_PREFIX);
}

function guestKeyFor(req) {
  const fwd = (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim();
  const ip = fwd || req.ip || (req.connection && req.connection.remoteAddress) || 'unknown';
  return GUEST_KEY_PREFIX + crypto.createHash('sha256').update(ip).digest('hex').slice(0, 24);
}

/** Usage/quota key for a request: account email, or guest key when signed out. */
function usageKeyFor(req) {
  return req.authEmail || guestKeyFor(req);
}

/* ------------------------------------------------------------------ */
/* Simple math CAPTCHA (anti-bot for login/register)                    */
/*                                                                     */
/* GET /api/captcha -> { id, question }. The client must send           */
/* { captchaId, captchaAnswer } with /api/login and /api/register.      */
/* Captchas are one-time use and expire after 5 minutes. In-memory      */
/* (ephemeral on free hosting — fine for a bot-speed-bump).             */
/* ------------------------------------------------------------------ */
const captchaStore = {};
const CAPTCHA_TTL_MS = 5 * 60 * 1000;

function newCaptcha() {
  const a = 1 + Math.floor(Math.random() * 9);
  const b = 1 + Math.floor(Math.random() * 9);
  const variants = [
    { q: a + ' + ' + b, a: a + b },
    { q: a + ' × ' + b, a: a * b },
    { q: (a + b) + ' − ' + a, a: b },
  ];
  const pick = variants[Math.floor(Math.random() * variants.length)];
  const id = crypto.randomBytes(8).toString('hex');
  captchaStore[id] = { answer: pick.a, createdAt: Date.now() };
  // prune expired entries
  const now = Date.now();
  for (const k of Object.keys(captchaStore)) {
    if (now - captchaStore[k].createdAt > CAPTCHA_TTL_MS) delete captchaStore[k];
  }
  return { id, question: pick.q };
}

function verifyCaptcha(id, answer) {
  const rec = id && captchaStore[id];
  if (!rec) return false;
  delete captchaStore[id]; // one-time use
  if (Date.now() - rec.createdAt > CAPTCHA_TTL_MS) return false;
  return parseInt(answer, 10) === rec.answer;
}

function checkCaptcha(req) {
  const body = req.body || {};
  return verifyCaptcha(body.captchaId, body.captchaAnswer);
}

app.get('/api/captcha', (req, res) => {
  res.json(newCaptcha());
});

/**
 * Email verification (demo mode — no SMTP configured yet).
 * A 6-digit code is generated at registration; in production this would be
 * emailed via Gmail/SendGrid. For now the code is returned in the API
 * response and shown in the UI so the flow is fully testable.
 * Referral bonuses are awarded at VERIFICATION time (not registration)
 * so fake/unverified emails can't farm credits.
 */
const VERIFY_CODE_TTL_MS = 15 * 60 * 1000; // 15 minutes
function newVerifyCode() {
  // crypto-random 6-digit code
  const n = crypto.randomInt(0, 1000000);
  return String(n).padStart(6, '0');
}
// Simple in-memory rate limit for resend-verification: max 5/hour per email
const resendAttempts = {};
function resendAllowed(email) {
  const now = Date.now();
  const arr = (resendAttempts[email] || []).filter((t) => now - t < 3600 * 1000);
  if (arr.length >= 5) return false;
  arr.push(now);
  resendAttempts[email] = arr;
  return true;
}

/**
 * POST /api/register  { email, password, referralCode? }
 * Creates an UNVERIFIED account, returns { email, needsVerification: true, demoCode }.
 * The user must verify via POST /api/verify-email before they can sign in.
 * If a valid referralCode is supplied, it is recorded; bonuses are awarded
 * at verification time.
 */
app.post('/api/register', (req, res) => {
  const email = normEmail(req.body && req.body.email);
  const password = (req.body && req.body.password || '').toString();
  const referralCode = (req.body && req.body.referralCode || '').toString().trim().toUpperCase();
  if (!validEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  if (!checkCaptcha(req)) return res.status(400).json({ error: 'Incorrect security answer. Please try again.', code: 'captcha_failed' });
  if (userStore.users[email]) return res.status(409).json({ error: 'An account with this email already exists. Please sign in.' });
  const { salt, hash } = hashPassword(password);
  const myCode = uniqueReferralCode();
  // Resolve referrer (can't refer yourself — the account doesn't exist yet, but guard anyway)
  let referredBy = null;
  if (referralCode) {
    const refEmail = findUserByReferralCode(referralCode);
    if (refEmail && refEmail !== email) referredBy = refEmail;
  }
  const verifyCode = newVerifyCode();
  userStore.users[email] = {
    salt,
    hash,
    createdAt: new Date().toISOString(),
    tokens: [],
    referralCode: myCode,
    referredBy,
    referralCount: 0,
    referralEarned: { images: 0, videos: 0 },
    emailVerified: false,
    verificationCode: verifyCode,
    verificationExpiry: Date.now() + VERIFY_CODE_TTL_MS,
  };
  saveUsers();
  // DEMO MODE: code returned in the response (replace with real email send in production).
  // Fallback: also log to server console so the code is recoverable from Render logs.
  console.log(`[verify] code for ${email}: ${verifyCode} (valid 15 min)`);
  res.status(201).json({ email, needsVerification: true, demoCode: verifyCode });
});

/**
 * POST /api/verify-email  { email, code }
 * Verifies the 6-digit code; on success marks the email verified, awards any
 * pending referral bonus, and returns a session { token, email, credits }.
 */
app.post('/api/verify-email', (req, res) => {
  const email = normEmail(req.body && req.body.email);
  const code = (req.body && req.body.code || '').toString().trim();
  const u = userStore.users[email];
  if (!u) return res.status(404).json({ error: 'Account not found. Please register first.' });
  if (u.emailVerified) {
    // Already verified — just issue a fresh session
    const token = newToken();
    u.tokens = (u.tokens || []).concat([{ token, createdAt: Date.now() }]).slice(-5);
    saveUsers();
    return res.json({ token, email, credits: creditsFor(email), alreadyVerified: true });
  }
  if (!u.verificationCode || !u.verificationExpiry || Date.now() > u.verificationExpiry) {
    return res.status(400).json({ error: 'This code has expired. Please request a new one.', code: 'code_expired' });
  }
  if (code !== u.verificationCode) {
    return res.status(400).json({ error: 'Incorrect verification code. Please try again.', code: 'code_invalid' });
  }
  // Success — verify + award pending referral bonus (anti-abuse: only verified emails earn)
  u.emailVerified = true;
  u.verificationCode = null;
  u.verificationExpiry = null;
  let referralApplied = false;
  if (u.referredBy) {
    awardReferralBonus(email);
    awardReferralBonus(u.referredBy);
    const ru = userStore.users[u.referredBy];
    if (ru) {
      ru.referralCount = (ru.referralCount || 0) + 1;
      ru.referralEarned = ru.referralEarned || { images: 0, videos: 0 };
      ru.referralEarned.images += REFERRAL_BONUS_IMAGES;
      ru.referralEarned.videos += REFERRAL_BONUS_VIDEOS;
    }
    referralApplied = true;
  }
  const token = newToken();
  u.tokens = (u.tokens || []).concat([{ token, createdAt: Date.now() }]).slice(-5);
  saveUsers();
  const credits = creditsFor(email);
  credits.referralApplied = referralApplied;
  res.json({ token, email, credits });
});

/**
 * POST /api/resend-verification  { email }
 * Issues a fresh 6-digit code (rate-limited: 5/hour per email).
 */
app.post('/api/resend-verification', (req, res) => {
  const email = normEmail(req.body && req.body.email);
  const u = userStore.users[email];
  if (!u) return res.status(404).json({ error: 'Account not found. Please register first.' });
  if (u.emailVerified) return res.status(400).json({ error: 'This email is already verified. Please sign in.' });
  if (!resendAllowed(email)) {
    return res.status(429).json({ error: 'Too many requests. Please try again in an hour.' });
  }
  const verifyCode = newVerifyCode();
  u.verificationCode = verifyCode;
  u.verificationExpiry = Date.now() + VERIFY_CODE_TTL_MS;
  saveUsers();
  // DEMO MODE: code returned in the response (replace with real email send in production).
  // Fallback: also log to server console so the code is recoverable from Render logs.
  console.log(`[verify] code for ${email}: ${verifyCode} (valid 15 min)`);
  res.json({ email, demoCode: verifyCode });
});

/**
 * POST /api/login  { email, password }
 * Verifies credentials, returns a fresh { token, email }.
 * Unverified emails get 403 email_not_verified.
 */
app.post('/api/login', (req, res) => {
  const email = normEmail(req.body && req.body.email);
  const password = (req.body && req.body.password || '').toString();
  if (!checkCaptcha(req)) return res.status(400).json({ error: 'Incorrect security answer. Please try again.', code: 'captcha_failed' });
  const u = userStore.users[email];
  if (u && u.authProvider === 'google' && !u.hash) {
    return res.status(401).json({ error: 'This account uses Google sign-in. Please use "Continue with Google".', code: 'google_only' });
  }
  if (!u || !verifyPassword(password, u.salt, u.hash)) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }
  if (!u.emailVerified) {
    return res.status(403).json({ error: 'Please verify your email before signing in. Check your verification code.', code: 'email_not_verified', email });
  }
  const token = newToken();
  u.tokens = (u.tokens || []).concat([{ token, createdAt: Date.now() }]).slice(-5); // keep last 5 sessions
  saveUsers();
  res.json({ token, email, credits: creditsFor(email) });
});

/**
 * POST /api/logout  (Authorization: Bearer <token>)
 * Invalidates the current session token.
 */
app.post('/api/logout', requireAuth, (req, res) => {
  const u = userStore.users[req.authEmail];
  const hdr = req.headers.authorization || '';
  const token = (hdr.match(/^Bearer\s+(\S+)$/i) || [])[1];
  if (u && token) {
    u.tokens = (u.tokens || []).filter((x) => x.token !== token);
    saveUsers();
  }
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Password reset                                                       */
/*                                                                     */
/* POST /api/forgot-password { email } — creates a one-time reset      */
/*   token (30 min expiry). DEMO MODE: the token is returned in the    */
/*   response because no email service is wired yet. Production must   */
/*   email the token link instead of returning it.                     */
/* POST /api/reset-password { token, newPassword } — sets the new      */
/*   password and revokes ALL sessions for safety.                     */
/* Always returns a generic message for unknown emails to avoid        */
/* account enumeration.                                                */
/* ------------------------------------------------------------------ */

/**
 * POST /api/forgot-password  { email }
 */
app.post('/api/forgot-password', (req, res) => {
  const email = normEmail(req.body && req.body.email);
  const generic = { ok: true, message: 'If an account exists for this email, a password reset token has been created.' };
  if (!validEmail(email)) return res.json(generic);
  const u = userStore.users[email];
  if (!u) return res.json(generic);
  const token = newToken();
  u.reset = { token, expires: Date.now() + 30 * 60 * 1000 };
  saveUsers();
  // DEMO: return the token directly (no email service wired yet).
  res.json({
    ok: true,
    message: 'Reset token created. In production this would be emailed to you; demo mode shows it below.',
    demoToken: token,
  });
});

/**
 * POST /api/reset-password  { token, newPassword }
 */
app.post('/api/reset-password', (req, res) => {
  const token = (req.body && req.body.token || '').toString().trim();
  const newPassword = (req.body && req.body.newPassword || '').toString();
  if (!token) return res.status(400).json({ error: 'Reset token is required.' });
  if (newPassword.length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  }
  let targetEmail = null;
  for (const email of Object.keys(userStore.users)) {
    const u = userStore.users[email];
    if (u && u.reset && u.reset.token === token) {
      if (Date.now() > u.reset.expires) {
        delete u.reset;
        saveUsers();
        return res.status(400).json({ error: 'This reset link has expired. Please request a new one.' });
      }
      targetEmail = email;
      break;
    }
  }
  if (!targetEmail) return res.status(400).json({ error: 'Invalid reset token.' });
  const u = userStore.users[targetEmail];
  const { salt, hash } = hashPassword(newPassword);
  u.salt = salt;
  u.hash = hash;
  delete u.reset;
  u.tokens = []; // revoke all sessions for safety
  saveUsers();
  res.json({ ok: true, message: 'Password reset successfully. Please sign in with your new password.' });
});

/**
 * POST /api/change-password  { currentPassword, newPassword }
 * (Authorization: Bearer <token>)
 * Verifies the current password, sets the new one (min 6 chars),
 * and invalidates all OTHER sessions for security.
 */
app.post('/api/change-password', requireAuth, (req, res) => {
  const email = req.authEmail;
  const u = userStore.users[email];
  const currentPassword = (req.body && req.body.currentPassword || '').toString();
  const newPassword = (req.body && req.body.newPassword || '').toString();
  if (!u) return res.status(404).json({ error: 'Account not found.' });
  if (!verifyPassword(currentPassword, u.salt, u.hash)) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  }
  if (currentPassword === newPassword) {
    return res.status(400).json({ error: 'New password must be different from the current one.' });
  }
  const { salt, hash } = hashPassword(newPassword);
  u.salt = salt;
  u.hash = hash;
  // Keep only the current session, revoke all others for safety.
  const hdr = req.headers.authorization || '';
  const token = (hdr.match(/^Bearer\s+(\S+)$/i) || [])[1];
  u.tokens = (u.tokens || []).filter((x) => x.token === token);
  saveUsers();
  res.json({ ok: true, message: 'Password changed successfully.' });
});

/**
 * DELETE /api/account  { password }
 * (Authorization: Bearer <token>)
 * Permanently deletes the account and its usage history.
 * Requires the password as confirmation.
 */
app.delete('/api/account', requireAuth, (req, res) => {
  const email = req.authEmail;
  const u = userStore.users[email];
  const password = (req.body && req.body.password || '').toString();
  if (!u) return res.status(404).json({ error: 'Account not found.' });
  if (!verifyPassword(password, u.salt, u.hash)) {
    return res.status(401).json({ error: 'Password is incorrect. Account was not deleted.' });
  }
  delete userStore.users[email];
  if (usageStore.users && usageStore.users[email]) delete usageStore.users[email];
  if (creationsStore.users && creationsStore.users[email]) delete creationsStore.users[email];
  if (feedbackStore.entries) {
    feedbackStore.entries = feedbackStore.entries.filter((e) => e.email !== email);
  }
  saveUsers();
  saveUsage();
  saveCreations();
  saveFeedback();
  res.json({ ok: true, message: 'Your account has been permanently deleted.' });
});

/** GET /api/me (Authorization: Bearer <token>) -> { email, limits, used, remaining, ads, profile } */
app.get('/api/me', requireAuth, (req, res) => {
  const base = creditsFor(req.authEmail);
  const u = userStore.users[req.authEmail] || {};
  base.profile = {
    displayName: u.displayName || u.googleName || null,
    username: u.username || null,
    photo: u.photo || u.googlePhoto || null,
    emailVerified: !!u.emailVerified,
    // Legacy accounts (field absent) are treated as complete — only brand-new
    // Google signups get profileComplete:false and see the setup screen.
    profileComplete: u.profileComplete !== false,
    authProvider: u.authProvider || 'email',
  };
  res.json(base);
});

/** Case-insensitive username lookup, optionally excluding one email. */
function findUserByUsername(usernameLower, excludeEmail) {
  for (const em of Object.keys(userStore.users || {})) {
    if (excludeEmail && normEmail(em) === normEmail(excludeEmail)) continue;
    const rec = userStore.users[em];
    if (rec && rec.usernameLower === usernameLower) return em;
  }
  return null;
}

/**
 * GET /api/profile/username-available?u=NAME (auth) -> { ok, available }
 * Live availability check used by the profile setup screen.
 */
app.get('/api/profile/username-available', requireAuth, (req, res) => {
  const username = String(req.query.u || '').trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
    return res.json({ ok: true, available: false, reason: 'format' });
  }
  const clash = findUserByUsername(username.toLowerCase(), req.authEmail);
  res.json({ ok: true, available: !clash });
});

/**
 * POST /api/profile/setup (auth) { displayName, username, photo? }
 * Saves the new user's profile and marks profileComplete. Photo is an
 * optional data-URL (jpeg/png/webp/gif, ~500KB max after base64).
 */
app.post('/api/profile/setup', requireAuth, (req, res) => {
  const email = req.authEmail;
  const u = userStore.users[email];
  if (!u) return res.status(401).json({ error: 'Please sign in first.', code: 'auth_required' });
  const body = req.body || {};
  const displayName = String(body.displayName || '').trim().slice(0, 40);
  const username = String(body.username || '').trim();
  if (!displayName) return res.status(400).json({ error: 'Please enter your display name.' });
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
    return res.status(400).json({ error: 'Username must be 3-20 characters (letters, numbers, _).' });
  }
  const unameLower = username.toLowerCase();
  if (findUserByUsername(unameLower, email)) {
    return res.status(409).json({ error: 'That username is taken. Try another one.' });
  }
  let photo = null;
  if (body.photo) {
    const p = String(body.photo);
    if (!/^data:image\/(jpeg|png|webp|gif);base64,/.test(p)) {
      return res.status(400).json({ error: 'Photo must be a JPEG, PNG, WebP or GIF image.' });
    }
    if (p.length > 700000) {
      return res.status(400).json({ error: 'Photo is too large. Please use a smaller image.' });
    }
    photo = p;
  }
  u.displayName = displayName;
  u.username = username;
  u.usernameLower = unameLower;
  if (photo) u.photo = photo;
  u.profileComplete = true;
  saveUsers();
  res.json({
    ok: true,
    profile: {
      displayName,
      username,
      photo: u.photo || u.googlePhoto || null,
      emailVerified: !!u.emailVerified,
      profileComplete: true,
      authProvider: u.authProvider || 'email',
    },
  });
});

/* ------------------------------------------------------------------ */
/* Google OAuth 2.0 login                                               */
/*                                                                     */
/* Real "Continue with Google" sign-in.                                 */
/*                                                                     */
/* Required Render environment variables:                              */
/*   GOOGLE_CLIENT_ID     - OAuth client ID (Google Cloud Console)      */
/*   GOOGLE_CLIENT_SECRET - OAuth client secret (NEVER expose publicly)*/
/* Optional:                                                           */
/*   GOOGLE_REDIRECT_URI  - defaults to the production callback URL    */
/*                                                                     */
/* Flow:                                                               */
/*   1. GET /auth/google[?ref=CODE] -> 302 redirect to Google          */
/*   2. Google redirects back to GET /auth/google/callback?code&state  */
/*   3. Server exchanges the code for tokens (server-to-server),       */
/*      fetches the user's profile from Google, creates/links the      */
/*      local account, issues our own session token, and redirects    */
/*      the browser to /?token=<session> (or /?oauth_error=...).      */
/*                                                                     */
/* Security notes:                                                     */
/* - The client SECRET lives only in this backend process. It is never */
/*   sent to the browser, never logged, and never in any response.     */
/* - `state` is a one-time random CSRF token (10-minute expiry).       */
/* - Google accounts are trusted as email-verified by Google.          */
/* ------------------------------------------------------------------ */

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID ||
  '201734170317-golukdkaodb660vudqsk5t06onufpavv.apps.googleusercontent.com';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
// IMPORTANT: Set GOOGLE_CLIENT_SECRET as environment variable on Render.
// Never commit the real secret to GitHub. Get it from Google Cloud Console.
const GOOGLE_REDIRECT_URI = (process.env.GOOGLE_REDIRECT_URI ||
  'https://ayaz-ai-studio.onrender.com/auth/google/callback').replace(/\/$/, '');
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const oauthStates = new Map(); // state -> { createdAt, ref }

function pruneOauthStates() {
  const now = Date.now();
  for (const [k, v] of oauthStates) {
    if (now - v.createdAt > OAUTH_STATE_TTL_MS) oauthStates.delete(k);
  }
}

/** Exchange an OAuth authorization code for tokens (server-to-server). */
function googleExchangeCode(code) {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams({
      code,
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      redirect_uri: GOOGLE_REDIRECT_URI,
      grant_type: 'authorization_code',
    }).toString();
    const req = https.request({
      hostname: 'oauth2.googleapis.com',
      path: '/token',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'AyazAIStudio/1.0',
      },
      timeout: 20000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          if (res.statusCode !== 200 || !j.access_token) {
            return reject(new Error('Token exchange failed: ' +
              (j.error_description || j.error || ('HTTP ' + res.statusCode))));
          }
          resolve(j);
        } catch (e) { reject(new Error('Token exchange: bad response from Google')); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Google token request timed out')); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/** Fetch the Google profile for an access token (server-to-server). */
function googleUserInfo(accessToken) {
  return new Promise((resolve, reject) => {
    const req = https.get('https://www.googleapis.com/oauth2/v3/userinfo', {
      timeout: 20000,
      headers: { 'Authorization': 'Bearer ' + accessToken, 'User-Agent': 'AyazAIStudio/1.0' },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          if (res.statusCode !== 200 || !j.email) {
            return reject(new Error('Could not verify Google account'));
          }
          resolve(j);
        } catch (e) { reject(new Error('Bad profile response from Google')); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Google profile request timed out')); });
    req.on('error', reject);
  });
}

/**
 * GET /auth/google[?ref=CODE]
 * Starts the Google OAuth flow with a 302 redirect to Google's consent
 * screen. `state` is a one-time CSRF token.
 */
app.get('/auth/google', (req, res) => {
  if (!GOOGLE_CLIENT_SECRET) {
    return res.status(500).send(
      '<h2>Google sign-in is not configured</h2>' +
      '<p>The server is missing the <b>GOOGLE_CLIENT_SECRET</b> environment variable. ' +
      'Set <b>GOOGLE_CLIENT_ID</b> and <b>GOOGLE_CLIENT_SECRET</b> in the hosting ' +
      'dashboard (Render &rarr; Environment), then redeploy.</p>'
    );
  }
  pruneOauthStates();
  // Optional referral passthrough: /auth/google?ref=CODE
  let ref = null;
  const rawRef = (req.query.ref || '').toString().trim().toUpperCase();
  if (rawRef) {
    const refEmail = findUserByReferralCode(rawRef);
    if (refEmail) ref = rawRef;
  }
  const state = crypto.randomBytes(16).toString('hex');
  oauthStates.set(state, { createdAt: Date.now(), ref });
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: GOOGLE_REDIRECT_URI,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    access_type: 'online',
    prompt: 'select_account',
  });
  res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + params.toString());
});

/**
 * GET /auth/google/callback?code=...&state=...
 * Google redirects here after consent. Validates `state`, exchanges the
 * code for tokens, verifies the Google profile, creates/links the local
 * account, issues our session token, and redirects to /?token=<session>
 * (or /?oauth_error=<message> on failure).
 */
app.get('/auth/google/callback', async (req, res) => {
  const fail = (msg) => res.redirect('/?oauth_error=' + encodeURIComponent(msg));
  try {
    if (!GOOGLE_CLIENT_SECRET) return fail('Google sign-in is not configured on the server.');
    const code = (req.query.code || '').toString();
    const state = (req.query.state || '').toString();
    const oauthErr = (req.query.error || '').toString();
    if (oauthErr) {
      const desc = (req.query.error_description || '').toString();
      return fail('Google sign-in was cancelled' + (desc ? ': ' + desc : '') + '.');
    }
    if (!code || !state) return fail('Invalid Google response. Please try again.');
    pruneOauthStates();
    const entry = oauthStates.get(state);
    oauthStates.delete(state); // one-time use
    if (!entry || Date.now() - entry.createdAt > OAUTH_STATE_TTL_MS) {
      return fail('Session expired. Please try signing in again.');
    }
    const tokens = await googleExchangeCode(code);
    const profile = await googleUserInfo(tokens.access_token);
    const email = normEmail(profile.email);
    if (!validEmail(email) || profile.email_verified === false) {
      return fail('Google did not provide a verified email address.');
    }
    let u = userStore.users[email];
    let isNew = false;
    if (!u) {
      // Brand-new account via Google: email already verified by Google,
      // no password needed (authProvider marks the sign-in method).
      u = {
        salt: null,
        hash: null,
        authProvider: 'google',
        googleId: profile.sub || null,
        googleName: profile.name || null,
        googlePhoto: profile.picture || null,
        displayName: profile.name || null,
        username: null,
        usernameLower: null,
        photo: profile.picture || null,
        profileComplete: true, // auto-complete from Google data, user can edit in Settings
        createdAt: new Date().toISOString(),
        tokens: [],
        referralCode: uniqueReferralCode(),
        referredBy: null,
        referralCount: 0,
        referralEarned: { images: 0, videos: 0 },
        emailVerified: true,
        verificationCode: null,
        verificationExpiry: null,
      };
      // Referral bonus — same deal as verified email signup
      if (entry.ref) {
        const refEmail = findUserByReferralCode(entry.ref);
        if (refEmail && refEmail !== email) {
          u.referredBy = refEmail;
          awardReferralBonus(email);
          awardReferralBonus(refEmail);
          const ru = userStore.users[refEmail];
          if (ru) {
            ru.referralCount = (ru.referralCount || 0) + 1;
            ru.referralEarned = ru.referralEarned || { images: 0, videos: 0 };
            ru.referralEarned.images += REFERRAL_BONUS_IMAGES;
            ru.referralEarned.videos += REFERRAL_BONUS_VIDEOS;
          }
        }
      }
      // Auto-generate username from email prefix
      const emailPrefix = email.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '');
      u.username = emailPrefix || 'user' + Date.now().toString(36);
      u.usernameLower = u.username.toLowerCase();
      userStore.users[email] = u;
      isNew = true;
    } else {
      // Existing account — link the Google identity and trust Google's
      // email verification. A previously set password keeps working.
      u.googleId = u.googleId || profile.sub || null;
      u.authProvider = u.authProvider || 'google';
      if (!u.googleName) u.googleName = profile.name || null;
      u.googlePhoto = profile.picture || u.googlePhoto || null;
      if (!u.emailVerified) u.emailVerified = true;
      if (!u.referralCode) u.referralCode = uniqueReferralCode();
      if (!Array.isArray(u.tokens)) u.tokens = [];
    }
    const token = newToken();
    u.tokens = (u.tokens || []).concat([{ token, createdAt: Date.now() }]).slice(-5);
    saveUsers();
    const needSetup = isNew || u.profileComplete === false;
    res.redirect('/?token=' + encodeURIComponent(token) + (isNew ? '&welcome=1' : '') + (needSetup ? '&setup=1' : ''));
  } catch (e) {
    console.log('Google OAuth callback failed:', e.message);
    fail('Google sign-in failed. Please try again.');
  }
});


/* ------------------------------------------------------------------ */
/* Feedback                                                             */
/*                                                                     */
/* POST /api/feedback { rating 1-5, text } — signed-in users can rate   */
/* the service and leave comments. Persisted by db.js (Postgres when   */
/* DATABASE_URL is set, JSON files otherwise).                          */
/* GET /api/feedback — returns the signed-in user's own feedback list   */
/* (newest first). No admin role exists yet, so this is a simple       */
/* per-user view for now.                                               */
/* ------------------------------------------------------------------ */

const FEEDBACK_MAX_TOTAL = 2000;

/* Populated by db.init() at boot (Postgres or JSON files). */
let feedbackStore = { entries: [] };
function saveFeedback() { db.saveFeedback(feedbackStore); }

/**
 * POST /api/feedback  { rating: 1-5, text }
 * (Authorization: Bearer <token>)
 */
app.post('/api/feedback', requireAuth, (req, res) => {
  const rating = parseInt(req.body && req.body.rating, 10);
  const text = (req.body && req.body.text || '').toString().trim().slice(0, 1000);
  if (!rating || rating < 1 || rating > 5) {
    return res.status(400).json({ error: 'Please choose a rating from 1 to 5 stars.' });
  }
  if (!text) {
    return res.status(400).json({ error: 'Please write a few words about your experience.' });
  }
  feedbackStore.entries.push({
    email: req.authEmail,
    rating,
    text,
    createdAt: new Date().toISOString(),
  });
  if (feedbackStore.entries.length > FEEDBACK_MAX_TOTAL) {
    feedbackStore.entries = feedbackStore.entries.slice(-FEEDBACK_MAX_TOTAL);
  }
  saveFeedback();
  res.status(201).json({ ok: true, message: 'Thank you for your feedback!' });
});

/**
 * GET /api/feedback  (Authorization: Bearer <token>)
 * Returns the signed-in user's own feedback (newest first).
 */
app.get('/api/feedback', requireAuth, (req, res) => {
  const mine = feedbackStore.entries
    .filter((e) => e.email === req.authEmail)
    .reverse();
  res.json({ feedback: mine });
});

/* ------------------------------------------------------------------ */
/* Newsletter                                                           */
/*                                                                     */
/* POST /api/newsletter { email } — public signup for product updates.  */
/* Persisted by db.js. Duplicates are ignored.                         */
/* ------------------------------------------------------------------ */

const NEWSLETTER_MAX_TOTAL = 10000;

/* Populated by db.init() at boot (Postgres or JSON files). */
let newsletterStore = { emails: [] };
function saveNewsletter() { db.saveNewsletter(newsletterStore); }

/**
 * POST /api/newsletter  { email }
 * Public — no auth required.
 */
app.post('/api/newsletter', (req, res) => {
  const email = normEmail(req.body && req.body.email);
  if (!validEmail(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  const exists = newsletterStore.emails.some((e) => e.email === email);
  if (exists) {
    return res.json({ ok: true, message: 'You are already subscribed. Thank you!' });
  }
  newsletterStore.emails.push({ email, createdAt: new Date().toISOString() });
  if (newsletterStore.emails.length > NEWSLETTER_MAX_TOTAL) {
    newsletterStore.emails = newsletterStore.emails.slice(-NEWSLETTER_MAX_TOTAL);
  }
  saveNewsletter();
  res.status(201).json({ ok: true, message: 'Subscribed! Welcome to the Ayaz AI Studio newsletter.' });
});

/* ------------------------------------------------------------------ */
/* My Creations (notebook)                                              */
/*                                                                     */
/* Every successful generation is logged per account by db.js:         */
/* { type, prompt, params, createdAt }. The actual image/video files    */
/* are NOT stored (they stream on-demand), so each entry offers a      */
/* "Regenerate" action that re-runs the same prompt.                   */
/* Capped at 100 entries per user (oldest dropped).                    */
/* ------------------------------------------------------------------ */

const CREATIONS_MAX_PER_USER = 100;

/* Populated by db.init() at boot (Postgres or JSON files). */
let creationsStore = { users: {} };
function saveCreations() { db.saveCreations(creationsStore); }

/** Log one successful generation for the notebook. */
function recordCreation(email, type, prompt, params) {
  if (isGuestKey(email)) return; // guests have no account notebook — nothing saved
  const list = creationsStore.users[email] || [];
  list.push({
    type,
    prompt: (prompt || '').toString().slice(0, 500),
    params: params || {},
    createdAt: new Date().toISOString(),
  });
  creationsStore.users[email] = list.slice(-CREATIONS_MAX_PER_USER);
  saveCreations();
}

/**
 * GET /api/my-creations  (Authorization: Bearer <token>)
 * Returns the user's generation history, newest first.
 */
app.get('/api/my-creations', requireAuth, (req, res) => {
  const list = (creationsStore.users[req.authEmail] || []).slice().reverse();
  res.json({ creations: list });
});

/* ------------------------------------------------------------------ */
/* Daily limits + rewarded ads                                          */
/*                                                                     */
/* Usage is tracked per account (email) and persisted by db.js —        */
/* PostgreSQL when DATABASE_URL is set (survives deploys), JSON files */
/* otherwise.                                                        */
/* ------------------------------------------------------------------ */

const DAILY_IMAGE_LIMIT = 6;
const DAILY_VIDEO_LIMIT = 2;

/** Base daily limits for a usage key (guests get the smaller quota). */
function baseLimitsFor(key) {
  return isGuestKey(key)
    ? { images: GUEST_DAILY_IMAGE_LIMIT, videos: GUEST_DAILY_VIDEO_LIMIT }
    : { images: DAILY_IMAGE_LIMIT, videos: DAILY_VIDEO_LIMIT };
}

/* ------------------------------------------------------------------ */
/* Rewarded ads (simulated for now)                                     */
/*                                                                     */
/* AD_PROVIDER = "simulated" | "adsterra"                               */
/* "simulated": frontend shows a 30s countdown, then calls              */
/*   POST /api/watch-ad-complete.                                       */
/* "adsterra": frontend must load Adsterra's rewarded-ad unit (see     */
/*   ADSTERRA_PLACEHOLDER comment in public/index.html) and call       */
/*   /api/watch-ad-complete ONLY after the provider's server-side      */
/*   postback verifies the completed view (anti-fraud).                 */
/* ------------------------------------------------------------------ */
const AD_PROVIDER = 'simulated'; // Adsterra removed: rewarded ads always use the simulated flow
const MAX_ADS_PER_DAY = 5;      // max rewarded-ad watches per user per day
const AD_REWARD_IMAGES = 2;     // +images per completed ad watch
const AD_REWARD_VIDEOS = 2;     // +videos per completed ad watch

/* Populated by db.init() at boot (Postgres or JSON files). */
let usageStore = { users: {} };
function saveUsage() { db.saveUsage(usageStore); }

function todayStr() { return new Date().toISOString().slice(0, 10); }

/** Usage record keyed by email (stable account identity). */
function getUsage(email) {
  const today = todayStr();
  let rec = usageStore.users[email];
  if (!rec || rec.date !== today) {
    rec = { date: today, images: 0, videos: 0, ads: 0, bonusImages: 0, bonusVideos: 0 };
    usageStore.users[email] = rec;
  }
  return rec;
}

/** Check the limit WITHOUT recording. Returns {ok} or {ok:false,status,message}. */
function checkLimit(email, type) {
  const rec = getUsage(email);
  const baseLimit = baseLimitsFor(email)[type === 'image' ? 'images' : 'videos'];
  const bonus = isGuestKey(email) ? 0 : (type === 'image' ? (rec.bonusImages || 0) : (rec.bonusVideos || 0));
  const limit = baseLimit + bonus;
  const used = type === 'image' ? rec.images : rec.videos;
  if (used >= limit) {
    return {
      ok: false,
      status: 429,
      message: isGuestKey(email)
        ? `Daily guest ${type} limit reached (${used}/${limit}). Create a free account for higher daily limits and saved creations, or try again tomorrow.`
        : `Daily ${type} limit reached (${used}/${limit}). Watch an ad to earn extra credits, or try again tomorrow.`,
    };
  }
  return { ok: true };
}

/** Record one generation after it succeeded. */
function recordUsage(email, type) {
  const rec = getUsage(email);
  if (type === 'image') rec.images++; else rec.videos++;
  saveUsage();
  const base = baseLimitsFor(email);
  const guest = isGuestKey(email);
  const totalImages = base.images + (guest ? 0 : (rec.bonusImages || 0));
  const totalVideos = base.videos + (guest ? 0 : (rec.bonusVideos || 0));
  return {
    images: Math.max(0, totalImages - rec.images),
    videos: Math.max(0, totalVideos - rec.videos),
    totalImages,
    totalVideos,
  };
}

/** Credits snapshot for an account (no recording). */
function creditsFor(email) {
  const rec = getUsage(email);
  const base = baseLimitsFor(email);
  const bonusImages = isGuestKey(email) ? 0 : (rec.bonusImages || 0);
  const bonusVideos = isGuestKey(email) ? 0 : (rec.bonusVideos || 0);
  const totalImages = base.images + bonusImages;
  const totalVideos = base.videos + bonusVideos;
  return {
    email,
    limits: { images: base.images, videos: base.videos },
    totals: { images: totalImages, videos: totalVideos },
    bonus: { images: bonusImages, videos: bonusVideos },
    used: { images: rec.images, videos: rec.videos },
    remaining: {
      images: Math.max(0, totalImages - rec.images),
      videos: Math.max(0, totalVideos - rec.videos),
    },
    ads: {
      watched: rec.ads || 0,
      max: MAX_ADS_PER_DAY,
      rewardImages: AD_REWARD_IMAGES,
      rewardVideos: AD_REWARD_VIDEOS,
    },
    adProvider: AD_PROVIDER,
  };
}

/**
 * POST /api/watch-ad-start — begin a rewarded-ad view.
 * (Authorization: Bearer <token>)
 * Stores the server-side start timestamp. The frontend must call this when
 * the ad actually starts rendering, then call /api/watch-ad-complete after
 * its countdown. Direct calls to /api/watch-ad-complete without a valid
 * start are rejected — this closes the console-fetch credit exploit.
 */
const AD_MIN_WATCH_MS = 30 * 1000; // minimum verified watch time
const adStartTimes = {}; // email -> timestamp ms (in-memory; resets on restart)
app.post('/api/watch-ad-start', requireAuth, (req, res) => {
  adStartTimes[req.authEmail] = Date.now();
  res.json({ started: true, minWatchMs: AD_MIN_WATCH_MS });
});

/**
 * POST /api/watch-ad-complete — award ad credits after a completed ad view.
 * (Authorization: Bearer <token>)
 * Requires a prior POST /api/watch-ad-start with >= 30s elapsed, otherwise
 * rejected (400). The start record is single-use: cleared after completion.
 * Simulated mode: frontend calls start when the 30s countdown begins.
 * Adsterra mode: call ONLY after server-side postback verifies the view.
 */
app.post('/api/watch-ad-complete', requireAuth, (req, res) => {
  const email = req.authEmail;
  const startedAt = adStartTimes[email];
  if (!startedAt) {
    return res.status(400).json({ error: 'Ad view not started. Call /api/watch-ad-start first.', code: 'ad_not_started' });
  }
  delete adStartTimes[email]; // single-use: prevent replay
  if (Date.now() - startedAt < AD_MIN_WATCH_MS) {
    return res.status(400).json({ error: 'Ad was not watched long enough. Please watch the full ad.', code: 'ad_too_short' });
  }
  const rec = getUsage(email);
  rec.ads = rec.ads || 0;
  if (rec.ads >= MAX_ADS_PER_DAY) {
    return res.status(429).json({ error: `You have watched all ${MAX_ADS_PER_DAY} ads for today. Try again tomorrow.` });
  }
  rec.ads++;
  rec.bonusImages = (rec.bonusImages || 0) + AD_REWARD_IMAGES;
  rec.bonusVideos = (rec.bonusVideos || 0) + AD_REWARD_VIDEOS;
  saveUsage();
  res.json({
    message: `Congratulations! +${AD_REWARD_IMAGES} images, +${AD_REWARD_VIDEOS} video credits earned!`,
    adsWatched: rec.ads,
    adsMax: MAX_ADS_PER_DAY,
    credits: creditsFor(email),
  });
});

/**
 * GET /api/generate-image?prompt=...&width=...&height=...
 * (Authorization: Bearer <token> OPTIONAL — guests allowed, smaller per-IP daily quota)
 * Primary: Pollinations.ai (free, no key required)
 * Fallback: Hugging Face Inference router (needs HF_TOKEN)
 */
/* ---------- Cloudflare Workers AI image (free daily quota) ---------- */
let lastCfImageError = '';
async function tryCloudflareImage(prompt) {
  if (!CF_ACCOUNT_ID || !CF_API_TOKEN) return null;
  lastCfImageError = '';
  const models = [
    '@cf/black-forest-labs/flux-1-schnell',
    '@cf/stabilityai/stable-diffusion-xl-base-1.0',
  ];
  for (const model of models) {
    const buf = await cfRunModel(model, prompt).catch(() => null);
    if (buf && buf.length > 5000) return buf;
  }
  return null;
}

function cfRunModel(model, prompt) {
  return new Promise((resolve) => {
    const isFlux = model.includes('flux');
    const body = JSON.stringify(isFlux ? { prompt, steps: 4 } : { prompt });
    const req = https.request({
      hostname: 'api.cloudflare.com',
      path: '/client/v4/accounts/' + CF_ACCOUNT_ID + '/ai/run/' + model,
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + CF_API_TOKEN,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 90000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const ct = res.headers['content-type'] || '';
        if (res.statusCode !== 200) {
          lastCfImageError = model.split('/').pop() + ' HTTP ' + res.statusCode + ': ' + buf.toString('utf8').slice(0, 130);
          return resolve(null);
        }
        try {
          if (ct.includes('json')) {
            const parsed = JSON.parse(buf.toString('utf8'));
            const b64 = parsed.result && parsed.result.image;
            if (b64) { lastCfImageError = ''; return resolve(Buffer.from(b64, 'base64')); }
            lastCfImageError = model.split('/').pop() + ' no-image-json';
            return resolve(null);
          }
          lastCfImageError = '';
          return resolve(buf); // binary image (e.g. SDXL PNG)
        } catch (e) {
          lastCfImageError = model.split('/').pop() + ' parse-error';
          return resolve(null);
        }
      });
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => { req.destroy(); lastCfImageError = 'cf timeout'; resolve(null); });
    req.on('error', (e) => { lastCfImageError = 'cf network: ' + e.message; resolve(null); });
    req.write(body);
    req.end();
  });
}

app.get('/api/generate-image', optionalAuth, async (req, res) => {
  const prompt = (req.query.prompt || '').toString().slice(0, 500);
  if (!prompt) return res.status(400).json({ error: 'prompt required' });
  const key = usageKeyFor(req); // account email, or guest key when signed out

  // Daily limit check (recorded only after the provider returns 200)
  const gate = checkLimit(key, 'image');
  if (!gate.ok) return res.status(gate.status).json({ error: gate.message });

  const width = Math.min(parseInt(req.query.width) || 512, 1024);
  const height = Math.min(parseInt(req.query.height) || 512, 1024);
  const seed = parseInt(req.query.seed) || Math.floor(Math.random() * 999999);

  // PRIORITY 0: Cloudflare Workers AI (free daily quota, reliable infra)
  try {
    const cfImg = await tryCloudflareImage(prompt);
    if (cfImg && cfImg.length > 5000) {
      const left = recordUsage(key, 'image');
      recordCreation(key, 'image', prompt, { width, height, seed, source: 'cloudflare-ai' });
      res.setHeader('X-Images-Left', left.images);
      res.setHeader('X-Videos-Left', left.videos);
      res.setHeader('X-Images-Total', left.totalImages);
      res.setHeader('X-Videos-Total', left.totalVideos);
      res.setHeader('X-Image-Source', 'cloudflare-ai');
      const isPng = cfImg[0] === 0x89 && cfImg[1] === 0x50;
      res.setHeader('Content-Type', isPng ? 'image/png' : 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(cfImg);
    }
  } catch (e) { /* fall through to Gemini */ }

  // PRIORITY 1: Google Gemini image generation (user's paid Pro key)
  try {
    const geminiImg = await tryGeminiImage(prompt);
    if (geminiImg && geminiImg.length > 5000) {
      const left = recordUsage(key, 'image');
      recordCreation(key, 'image', prompt, { width, height, seed, source: 'gemini-image' });
      res.setHeader('X-Images-Left', left.images);
      res.setHeader('X-Videos-Left', left.videos);
      res.setHeader('X-Images-Total', left.totalImages);
      res.setHeader('X-Videos-Total', left.totalVideos);
      res.setHeader('X-Image-Source', 'gemini-image');
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(geminiImg);
    }
  } catch (e) { /* fall through to Pollinations */ }

  // PRIORITY 2: Pollinations.ai (free, no key required).
  // Its free tier intermittently returns 402/503 in windows — retry several
  // times with fresh seeds and alternating models so a single user request
  // almost always lands an image.
  const pollModels = ['flux', 'turbo'];
  for (let attempt = 0; attempt < 6; attempt++) {
    const trySeed = seed + attempt * 7919 + Math.floor(Math.random() * 500);
    const tryModel = pollModels[attempt % pollModels.length];
    const url =
      `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}` +
      `?width=${width}&height=${height}&seed=${trySeed}&nologo=true&model=${tryModel}`;
    const got = await fetchImageBuffer(url, 45000).catch(() => null);
    if (got && got.status === 200 && got.body && got.body.length > 5000) {
      const left = recordUsage(key, 'image');
      recordCreation(key, 'image', prompt, { width, height, seed: trySeed });
      res.setHeader('X-Images-Left', left.images);
      res.setHeader('X-Videos-Left', left.videos);
      res.setHeader('X-Images-Total', left.totalImages);
      res.setHeader('X-Videos-Total', left.totalVideos);
      res.setHeader('Content-Type', got.contentType || 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(got.body);
    }
    if (attempt < 5) await new Promise((r) => setTimeout(r, 1200));
  }

  // Try Hugging Face fallback if token is configured
  if (HF_TOKEN) return generateViaHF(prompt, res, key);
  return res.status(502).json({ error: 'Image provider is busy right now — please try again in a moment.' });
});

/** Fetch a URL into a Buffer, following up to 3 redirects.
 *  Resolves { status, body, contentType } or null on network error. */
function fetchImageBuffer(url, timeoutMs, redirectsLeft = 3) {
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: timeoutMs }, (imgRes) => {
      if (imgRes.statusCode >= 300 && imgRes.statusCode < 400 && imgRes.headers.location && redirectsLeft > 0) {
        imgRes.resume();
        return resolve(fetchImageBuffer(imgRes.headers.location, timeoutMs, redirectsLeft - 1));
      }
      const chunks = [];
      imgRes.on('data', (c) => chunks.push(c));
      imgRes.on('end', () => resolve({
        status: imgRes.statusCode,
        body: Buffer.concat(chunks),
        contentType: imgRes.headers['content-type'],
      }));
      imgRes.on('error', () => resolve(null));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

/** Generate image via Google Gemini. Uses the existing GEMINI_API_KEY.
 *  Tries current image models in order — the old experimental model name
 *  was retired by Google, which made this path fail silently.
 *  Returns Buffer or null. */
async function tryGeminiImage(prompt) {
  if (!GEMINI_API_KEY) return null;
  lastGeminiImageError = '';
  const models = [
    'gemini-2.5-flash-image',
  ];
  for (const model of models) {
    const buf = await tryGeminiModel(model, prompt);
    if (buf && buf.length > 5000) return buf;
  }
  return null;
}

let lastGeminiImageError = '';
function tryGeminiModel(model, prompt) {
  return new Promise((resolve) => {
    const body = JSON.stringify({
      contents: [{ parts: [{ text: 'Generate a photorealistic image: ' + prompt }] }],
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
    });
    const req = https.request({
      hostname: 'generativelanguage.googleapis.com',
      path: '/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(GEMINI_API_KEY),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 60000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed.error) {
            lastGeminiImageError += (lastGeminiImageError ? ' | ' : '') + model + ' HTTP ' + res.statusCode + ': ' + String(parsed.error.message || '').slice(0, 140);
            return resolve(null);
          }
          const parts = parsed.candidates?.[0]?.content?.parts || [];
          for (const p of parts) {
            if (p.inlineData && p.inlineData.data) {
              lastGeminiImageError = '';
              return resolve(Buffer.from(p.inlineData.data, 'base64'));
            }
          }
          lastGeminiImageError += (lastGeminiImageError ? ' | ' : '') + model + ' no-image: ' + data.slice(0, 140);
        } catch (e) {
          lastGeminiImageError += (lastGeminiImageError ? ' | ' : '') + model + ' unparseable: ' + data.slice(0, 100);
        }
        resolve(null);
      });
    });
    req.on('timeout', () => { req.destroy(); lastGeminiImageError += (lastGeminiImageError ? ' | ' : '') + model + ' timeout'; resolve(null); });
    req.on('error', (e) => { lastGeminiImageError += (lastGeminiImageError ? ' | ' : '') + model + ' network: ' + e.message; resolve(null); });
    req.write(body);
    req.end();
  });
}

/** Fallback: Hugging Face Inference router. Needs HF_TOKEN env var.
 *  Tries current models in order — SDXL base was deprecated by the
 *  hf-inference provider (HTTP 410), FLUX.1-schnell is the live default. */
async function generateViaHF(prompt, res, email) {
  const models = [
    'stabilityai/stable-diffusion-3-medium-diffusers',
  ];
  const details = [];
  for (let mi = 0; mi < models.length; mi++) {
    const model = models[mi];
    // The primary model can answer 503 while it loads — wait and retry it.
    const maxTries = mi === 0 ? 3 : 1;
    for (let t = 0; t < maxTries; t++) {
      const got = await hfInferOnce(model, prompt).catch(() => null);
      if (got && got.status === 200 && got.body && got.body.length > 5000) {
        const left = recordUsage(email, 'image');
        recordCreation(email, 'image', prompt, { source: 'hf-' + model });
        res.setHeader('X-Images-Left', left.images);
        res.setHeader('X-Videos-Left', left.videos);
        res.setHeader('X-Images-Total', left.totalImages);
        res.setHeader('X-Videos-Total', left.totalVideos);
        res.setHeader('Content-Type', got.contentType || 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.send(got.body);
      }
      if (got && got.detail) details.push(model.split('/').pop() + ': ' + got.detail.slice(0, 90));
      if (got && got.status === 503 && t < maxTries - 1) {
        await new Promise((r) => setTimeout(r, 20000));
        continue;
      }
      break;
    }
  }
  if (lastGeminiImageError) details.unshift('gemini: ' + lastGeminiImageError);
  if (lastCfImageError) details.unshift('cf: ' + lastCfImageError);
  return res.status(502).json({
    error: 'Image provider is busy right now — please try again in a moment.',
    detail: details.join(' | ').slice(0, 700),
  });
}

function hfInferOnce(model, prompt) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ inputs: prompt });
    const req = https.request({
      hostname: 'router.huggingface.co',
      path: '/hf-inference/models/' + model,
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${HF_TOKEN}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 120000,
    }, (hfRes) => {
      const chunks = [];
      hfRes.on('data', (c) => chunks.push(c));
      hfRes.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({
          status: hfRes.statusCode,
          body: buf,
          contentType: hfRes.headers['content-type'],
          detail: hfRes.statusCode !== 200 ? buf.toString('utf8').slice(0, 300) : '',
        });
      });
      hfRes.on('error', () => resolve(null));
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(body);
    req.end();
  });
}

app.get('/api/health', (req, res) => res.json({
  ok: true,
  hfFallback: !!HF_TOKEN,
  cfAI: !!(CF_ACCOUNT_ID && CF_API_TOKEN),
  video: true,
  chat: true,
  studyMode: true,
  chatDailyLimit: CHAT_DAILY_LIMIT,
  uploads: true,
  auth: true,
  googleOAuth: !!GOOGLE_CLIENT_SECRET,
  passwordReset: true,
  newsletter: true,
  adProvider: AD_PROVIDER,
  adsPerDay: MAX_ADS_PER_DAY,
  adReward: { images: AD_REWARD_IMAGES, videos: AD_REWARD_VIDEOS },
  tts: true,
}));

/* ------------------------------------------------------------------ */
/* FREE Text-to-Speech (Edge-TTS neural voices, Google fallback)       */
/*                                                                     */
/* GET /api/tts?text=...&lang=ur — returns MP3 audio.                   */
/* Supports: ur (Urdu), en (English), hi (Hindi), ar (Arabic), etc.     */
/* Primary: Edge-TTS (ur-PK-AsadNeural for Urdu - natural quality)      */
/* Fallback: Google Translate TTS                                      */
/* ------------------------------------------------------------------ */
const TTS_VOICES = {
  ur: 'ur-PK-AsadNeural',        // Urdu male (Pakistan)
  ur_f: 'ur-PK-UzmaNeural',      // Urdu female (Pakistan)
  ur_in: 'ur-IN-SalmanNeural',   // Urdu male (India)
  ur_in_f: 'ur-IN-GulNeural',    // Urdu female (India)
  hi: 'hi-IN-MadhurNeural',      // Hindi male
  hi_f: 'hi-IN-SwaraNeural',     // Hindi female
  ar: 'ar-SA-HamedNeural',       // Arabic male
  ar_f: 'ar-SA-ZariyahNeural',   // Arabic female
  en: 'en-US-GuyNeural',         // English male
  en_f: 'en-US-AriaNeural',      // English female
};

/**
 * GET /api/tts-smart — Smart Desi TTS
 * Takes Roman Urdu/Hindi text, auto-converts to proper script via Gemini,
 * then synthesizes with Microsoft Neural Pakistani/Indian voices.
 * Query: ?text=...&lang=ur (ur, ur_f, hi, hi_f)
 */
app.get('/api/tts-smart', requireAuth, async (req, res) => {
  const rawText = (req.query.text || '').toString().slice(0, 500);
  if (!rawText) return res.status(400).json({ error: 'text required' });
  const lang = (req.query.lang || 'ur').toString().slice(0, 6).replace(/[^a-z_]/gi, '');

  try {
    // Step 1: Convert Roman to proper script via Gemini
    const isHindi = lang.startsWith('hi');
    const convertPrompt = isHindi
      ? `Convert this Roman Hindi/Hinglish text to proper Devanagari Hindi script with natural pauses (use ... for pauses and । for sentence ends). Return ONLY the converted text, nothing else:\n\n${rawText}`
      : `Convert this Roman Urdu text to proper Urdu script (Nastaliq style) with natural pauses (use ... for pauses and ، for commas). Return ONLY the converted text, nothing else:\n\n${rawText}`;
    let desiText = rawText;
    try {
      desiText = await geminiText(convertPrompt, '', 15000);
      desiText = desiText.trim().slice(0, 500) || rawText;
    } catch (e) { /* fall back to original text */ }

    // Step 2: Synthesize via Edge-TTS with desi voice
    const voice = TTS_VOICES[lang] || TTS_VOICES['ur'];
    const tmpFile = tmpName('tts-smart', 'mp3');
    const edgeProc = spawn('python3', ['-m', 'edge_tts', '--voice', voice, '--text', desiText, '--write-media', tmpFile], { timeout: 25000 });

    let edgeFailed = false;
    edgeProc.on('error', () => { edgeFailed = true; });
    edgeProc.on('close', (code) => {
      if (code === 0 && !edgeFailed && fs.existsSync(tmpFile)) {
        const stat = fs.statSync(tmpFile);
        if (stat.size > 1000) {
          res.setHeader('Content-Type', 'audio/mpeg');
          res.setHeader('X-TTS-Source', 'edge-tts-smart');
          res.setHeader('X-TTS-Text', encodeURIComponent(desiText.slice(0, 200)));
          const stream = fs.createReadStream(tmpFile);
          stream.on('close', () => { try { fs.unlinkSync(tmpFile); } catch (e) {} });
          return stream.pipe(res);
        }
      }
      try { fs.unlinkSync(tmpFile); } catch (e) {}
      res.status(502).json({ error: 'smart TTS failed' });
    });
  } catch (e) {
    res.status(502).json({ error: 'smart TTS error: ' + e.message });
  }
});

app.get('/api/tts', requireAuth, async (req, res) => {
  const text = (req.query.text || '').toString().slice(0, 500);
  if (!text) return res.status(400).json({ error: 'text required' });
  const lang = (req.query.lang || 'ur').toString().slice(0, 6).replace(/[^a-z_]/gi, '');
  const voice = TTS_VOICES[lang] || TTS_VOICES['ur'];

  // Try Edge-TTS first (better quality)
  const tmpFile = tmpName('tts', 'mp3');
  const edgeProc = spawn('python3', ['-m', 'edge_tts', '--voice', voice, '--text', text, '--write-media', tmpFile], { timeout: 20000 });

  let edgeFailed = false;
  edgeProc.on('error', () => { edgeFailed = true; });
  edgeProc.on('close', (code) => {
    if (code === 0 && !edgeFailed && fs.existsSync(tmpFile)) {
      const stat = fs.statSync(tmpFile);
      if (stat.size > 1000) {
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.setHeader('X-TTS-Engine', 'edge-tts');
        fs.createReadStream(tmpFile).pipe(res).on('close', () => safeUnlink(tmpFile));
        return;
      }
    }
    // Fallback to Google TTS
    safeUnlink(tmpFile);
    googleTTS(text, lang, res);
  });
});

function googleTTS(text, lang, res) {
  const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&tl=${lang}&client=tw-ob&q=${encodeURIComponent(text)}`;
  https.get(ttsUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    timeout: 15000,
  }, (ttsRes) => {
    const ct = (ttsRes.headers['content-type'] || '').toLowerCase();
    if (ttsRes.statusCode !== 200 || !ct.includes('audio')) {
      ttsRes.resume();
      return res.status(502).json({ error: 'TTS failed' });
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-TTS-Engine', 'google');
    ttsRes.pipe(res);
  }).on('timeout', function() { this.destroy(); if (!res.headersSent) res.status(504).json({ error: 'TTS timeout' }); })
    .on('error', () => { if (!res.headersSent) res.status(502).json({ error: 'TTS error' }); });
}

/* ------------------------------------------------------------------ */
/* FREE video generation                                                */
/*                                                                     */
/* Honest design: there is no keyless, truly-free text-to-video AI API. */
/* pollinations.ai has no video endpoint; HF video models are not on   */
/* the serverless Inference API (they need paid Endpoints/GPU). So the  */
/* free path is: generate an AI still (pollinations, keyless) then     */
/* animate it into a real MP4 with ffmpeg (Ken Burns zoom/pan).        */
/* If HF_TOKEN is set we *try* a true AI video model first and fall    */
/* back to animation on any failure.                                   */
/* ------------------------------------------------------------------ */

const VIDEO_OUT = 720;          // output resolution (square)
const VIDEO_FPS = 25;
const MAX_VIDEO_SEC = 8;

function tmpName(prefix, ext) {
  return path.join(os.tmpdir(), `${prefix}-${crypto.randomBytes(8).toString('hex')}.${ext}`);
}
function safeUnlink(p) {
  if (!p) return;
  fs.unlink(p, () => {});
}

/** Download a URL to a temp file. Resolves with the temp path. */
function downloadToTemp(url, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const tmp = tmpName('aas-img', 'jpg');
    const file = fs.createWriteStream(tmp);
    const req = https.get(url, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        file.close(() => safeUnlink(tmp));
        return reject(new Error('image provider returned ' + res.statusCode));
      }
      res.pipe(file);
      file.on('finish', () => file.close(() => resolve(tmp)));
    });
    req.on('timeout', () => { req.destroy(); file.close(() => safeUnlink(tmp)); reject(new Error('image download timeout')); });
    req.on('error', (e) => { file.close(() => safeUnlink(tmp)); reject(e); });
  });
}

/** ffmpeg zoompan filter for a motion style. frames = total output frames. */
function motionFilter(motion, frames) {
  const S = VIDEO_OUT;
  const base = 'scale=1536:1536';
  const xy = `x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
  switch (motion) {
    case 'zoomout':
      return `${base},zoompan=z='max(1.5-0.002*on,1.0)':d=${frames}:${xy}:s=${S}x${S}:fps=${VIDEO_FPS}`;
    case 'panleft':
      return `${base},zoompan=z=1.4:d=${frames}:x='(iw-iw/zoom)*on/${frames}':y='ih/2-(ih/zoom/2)':s=${S}x${S}:fps=${VIDEO_FPS}`;
    case 'panright':
      return `${base},zoompan=z=1.4:d=${frames}:x='(iw-iw/zoom)*(1-on/${frames})':y='ih/2-(ih/zoom/2)':s=${S}x${S}:fps=${VIDEO_FPS}`;
    case 'zoomin':
    default:
      return `${base},zoompan=z='min(1.0+0.002*on,1.5)':d=${frames}:${xy}:s=${S}x${S}:fps=${VIDEO_FPS}`;
  }
}

function runFfmpeg(imgPath, vidPath, vf, frames) {
  return new Promise((resolve, reject) => {
    const args = ['-y', '-v', 'error', '-i', imgPath,
      '-vf', vf, '-frames:v', String(frames),
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart', vidPath];
    const p = spawn('ffmpeg', args, { timeout: 180000 });
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error('ffmpeg exited ' + code + ': ' + err.slice(0, 200)));
    });
  });
}

/** Best-effort: try a true AI video model on HF (needs HF_TOKEN). Resolves video bytes or null. */
function tryHFVideo(prompt) {
  return new Promise((resolve) => {
    if (!HF_TOKEN) return resolve(null);
    const body = JSON.stringify({ inputs: prompt });
    const req = https.request({
      hostname: 'router.huggingface.co',
      path: '/hf-inference/models/damo-vilab/text-to-video-ms-1.7b',
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${HF_TOKEN}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 90000,
    }, (res) => {
      const ct = (res.headers['content-type'] || '').toLowerCase();
      if (res.statusCode !== 200 || !ct.startsWith('video/')) {
        res.resume(); // drain
        return resolve(null); // model unsupported -> fall back to animation
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.write(body);
    req.end();
  });
}

/**
 * Real AI video via SiliconFlow (Wan 2.2 T2V). Rotates through SILICONFLOW_KEYS;
 * keys reporting insufficient balance are skipped for this call.
 * Resolves video bytes or null.
 */
/* Video provider diagnostics: last failure reasons, surfaced on failed jobs */
let videoDiag = [];
function vdiag(s) {
  try {
    videoDiag.push(String(s).slice(0, 200));
    if (videoDiag.length > 40) videoDiag.shift();
  } catch (e) {}
}

function trySiliconFlowVideo(prompt) {
  return new Promise((resolve) => {
    if (!SILICONFLOW_KEYS.length) return resolve(null);
    const keys = [...SILICONFLOW_KEYS];
    // Start from rotation index for even usage
    const startIdx = sfKeyIndex % keys.length;
    const ordered = keys.map((_, i) => keys[(startIdx + i) % keys.length]);

    const SF_MODELS = ['Wan-AI/Wan2.2-T2V-A14B', 'Wan-AI/Wan2.1-T2V-14B', 'Wan-AI/Wan2.1-T2V-1.3B'];
    const tryKey = (ki, mi) => {
      if (ki >= ordered.length) return resolve(null);
      if (mi >= SF_MODELS.length) return tryKey(ki + 1, 0);
      const key = ordered[ki];
      const body = JSON.stringify({
        model: SF_MODELS[mi],
        prompt: prompt.slice(0, 500),
        negative_prompt: 'cartoon, blurry, low quality',
      });
      const submitReq = https.request({
        hostname: 'api.siliconflow.com',
        path: '/v1/video/submit',
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 30000,
      }, (submitRes) => {
        let data = '';
        submitRes.on('data', (c) => data += c);
        submitRes.on('end', () => {
          let requestId = null;
          try { requestId = JSON.parse(data).requestId; } catch (e) {}
          if (!requestId) {
            // Key exhausted, model disabled, or error -> next model, then next key
            vdiag('sf key' + (ki + 1) + ' ' + SF_MODELS[mi].split('/').pop() + ': ' + data.slice(0, 100));
            return tryKey(ki, mi + 1);
          }
          // Mark this key as used for rotation
          sfKeyIndex = (startIdx + ki + 1) % keys.length;
          pollStatus(key, requestId, 0);
        });
      });
      submitReq.on('timeout', () => { submitReq.destroy(); tryKey(ki, mi + 1); });
      submitReq.on('error', () => tryKey(ki, mi + 1));
      submitReq.write(body);
      submitReq.end();
    };

    const pollStatus = (key, requestId, attempts) => {
      if (attempts > 40) { vdiag('sf: poll timeout'); return resolve(null); } // ~10 min max
      const body = JSON.stringify({ requestId });
      const statusReq = https.request({
        hostname: 'api.siliconflow.com',
        path: '/v1/video/status',
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 20000,
      }, (statusRes) => {
        let data = '';
        statusRes.on('data', (c) => data += c);
        statusRes.on('end', () => {
          let parsed = {};
          try { parsed = JSON.parse(data); } catch (e) {}
          if (parsed.status === 'Succeed' && parsed.results?.videos?.[0]?.url) {
            downloadVideo(parsed.results.videos[0].url);
          } else if (parsed.status === 'Failed') {
            vdiag('sf: task failed');
            resolve(null);
          } else {
            setTimeout(() => pollStatus(key, requestId, attempts + 1), 15000);
          }
        });
      });
      statusReq.on('timeout', () => { statusReq.destroy(); setTimeout(() => pollStatus(key, requestId, attempts + 1), 15000); });
      statusReq.on('error', () => setTimeout(() => pollStatus(key, requestId, attempts + 1), 15000));
      statusReq.write(body);
      statusReq.end();
    };

    const downloadVideo = (url) => {
      https.get(url, { timeout: 60000 }, (dlRes) => {
        if (dlRes.statusCode !== 200) { dlRes.resume(); return resolve(null); }
        const chunks = [];
        dlRes.on('data', (c) => chunks.push(c));
        dlRes.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve(buf.length > 10000 ? buf : null);
        });
      }).on('timeout', function() { this.destroy(); resolve(null); })
        .on('error', () => resolve(null));
    };

    tryKey(0, 0);
  });
}

/**
 * PRIORITY 1: Agnes AI video (agnes-video-2.5-flash, $0/sec limited time).
 * Use first — offer may end. OpenAI-compatible API.
 */
/**
 * Agnes AI video (agnes-video-2.5-flash, $0/sec limited time).
 * Async API (vendor docs, verified 2026-12-04): POST create task with
 * { model, prompt, mode: 'text', seconds: '5' } -> video_id, then poll
 * GET /agnesapi?video_id=<id>&model_name=<model> until completed.
 * Tries both create paths (/v1/video/generations, /v1/videos).
 */
function tryAgnesVideo(prompt) {
  return new Promise((resolve) => {
    const key = process.env.AGNES_API_KEY;
    if (!key) return resolve(null);
    const MODEL = 'agnes-video-2.5-flash';
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };

    const postJson = (path, payload) => new Promise((res2) => {
      const body = JSON.stringify(payload);
      const req = https.request('https://apihub.agnes-ai.com' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key, 'Content-Length': Buffer.byteLength(body) },
        timeout: 45000
      }, (resp) => {
        let d = '';
        resp.on('data', (c) => (d += c));
        resp.on('end', () => { let p = null; try { p = JSON.parse(d); } catch (e) {} res2({ status: resp.statusCode, data: d, parsed: p }); });
      });
      req.on('error', () => res2({ status: 0, data: '', parsed: null }));
      req.on('timeout', () => { req.destroy(); res2({ status: 0, data: 'timeout', parsed: null }); });
      req.write(body); req.end();
    });
    const getJson = (path) => new Promise((res2) => {
      const req = https.request('https://apihub.agnes-ai.com' + path, {
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + key },
        timeout: 30000
      }, (resp) => {
        let d = '';
        resp.on('data', (c) => (d += c));
        resp.on('end', () => { let p = null; try { p = JSON.parse(d); } catch (e) {} res2({ status: resp.statusCode, data: d, parsed: p }); });
      });
      req.on('error', () => res2({ status: 0, data: '', parsed: null }));
      req.on('timeout', () => { req.destroy(); res2({ status: 0, data: 'timeout', parsed: null }); });
      req.end();
    });
    const findUrl = (o) => {
      if (!o || typeof o !== 'object') return null;
      for (const k of ['url', 'video_url', 'download_url', 'output_url', 'file_url']) {
        if (typeof o[k] === 'string' && o[k].startsWith('http')) return o[k];
      }
      for (const k of ['data', 'output', 'result', 'video']) {
        const u = findUrl(o[k]); if (u) return u;
      }
      if (Array.isArray(o)) { for (const it of o) { const u = findUrl(it); if (u) return u; } }
      return null;
    };
    const findId = (o) => {
      if (!o || typeof o !== 'object') return null;
      for (const k of ['id', 'task_id', 'video_id', 'job_id']) {
        if (typeof o[k] === 'string' && o[k]) return o[k];
      }
      if (o.data) return findId(o.data);
      return null;
    };
    const downloadVideoUrl = (url) => {
      https.get(url, { timeout: 90000 }, (resp) => {
        if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) return downloadVideoUrl(resp.headers.location);
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => { const b = Buffer.concat(chunks); done(b.length > 50000 ? b : null); });
        resp.on('error', () => done(null));
      }).on('error', () => done(null));
    };

    const poll = async (videoId, attempts) => {
      if (settled) return;
      if (attempts > 80) { vdiag('agnes: poll timeout'); return done(null); }
      const r = await getJson('/agnesapi?video_id=' + encodeURIComponent(videoId) + '&model_name=' + MODEL);
      const p = r.parsed || {};
      // A poll error (e.g. content_policy_violation) means the task is
      // dead — fail fast instead of polling a corpse for 8 minutes.
      if (r.status >= 400 || p.error) {
        vdiag('agnes poll error: HTTP ' + r.status + ' ' + (r.data || '').slice(0, 130));
        return 'failed';
      }
      const status = (p.status || p.data?.status || '').toString().toLowerCase();
      const url = findUrl(p);
      if (url && (status === 'completed' || status === 'succeeded' || status === 'success' || status === '')) {
        downloadVideoUrl(url); return 'done';
      }
      if (status === 'failed' || status === 'error') { vdiag('agnes: task failed ' + JSON.stringify(p).slice(0, 120)); return 'failed'; }
      await new Promise((w) => setTimeout(w, 6000));
      return poll(videoId, attempts + 1);
    };

    const attempt = async (n) => {
      if (settled) return;
      const payload = { model: MODEL, prompt: prompt.slice(0, 500), mode: 'text', seconds: '5' };
      const paths = ['/v1/video/generations', '/v1/videos'];
      // Agnes free tier runs a shared queue: "video_queue_full" (503) is
      // common at busy times — retry the create for ~5 minutes.
      let videoId = null;
      for (let a = 0; a < 7 && !videoId && !settled; a++) {
        for (const path of paths) {
          const r = await postJson(path, payload);
          const url = findUrl(r.parsed);
          if (url) { downloadVideoUrl(url); return; }
          const id = findId(r.parsed);
          if (id) { videoId = id; break; }
          vdiag('agnes create ' + path + ' try' + (a + 1) + ': HTTP ' + r.status + ' ' + (r.data || '').slice(0, 110));
        }
        if (!videoId && a < 6) await new Promise((w) => setTimeout(w, 45000));
      }
      if (!videoId) return done(null);
      const outcome = await poll(videoId, 0);
      // Their async moderation is flaky (the same prompt can pass or be
      // rejected) — one fresh task is worth trying before giving up.
      if (outcome === 'failed' && n < 1 && !settled) { vdiag('agnes: retrying with a fresh task'); return attempt(n + 1); }
      if (outcome === 'failed') return done(null);
    };
    attempt(0).catch(() => done(null));
  });
}

function tryNovAIVideo(prompt) {
  return new Promise((resolve) => {
    if (!NOVAI_API_KEY) return resolve(null);
    const body = JSON.stringify({
      model: 'cogvideox-flash',
      prompt: prompt.slice(0, 500),
    });
    const req = https.request({
      hostname: 'aiapi-pro.com',
      path: '/v1/video/generations',
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${NOVAI_API_KEY}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 30000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          const url = parsed.data?.[0]?.url || parsed.url;
          if (url) return downloadVideoUrl(url, resolve);
          // Async: poll if task id returned
          const taskId = parsed.id || parsed.task_id;
          if (taskId) return pollNovAI(taskId, 0, resolve);
        } catch (e) {}
        vdiag('novai submit: HTTP ' + res.statusCode + ' ' + data.slice(0, 120));
        resolve(null);
      });
    });
    req.on('timeout', () => { req.destroy(); vdiag('novai: submit timeout'); resolve(null); });
    req.on('error', () => { vdiag('novai: network error'); resolve(null); });
    req.write(body);
    req.end();
  });
}

function pollNovAI(taskId, attempts, resolve) {
  if (attempts > 20) { vdiag('novai: poll timeout (task never finished)'); return resolve(null); }
  https.get({
    hostname: 'aiapi-pro.com',
    path: `/v1/video/generations/${taskId}?model=cogvideox-flash`,
    headers: { 'Authorization': `Bearer ${NOVAI_API_KEY}` },
    timeout: 15000,
  }, (res) => {
    let data = '';
    res.on('data', (c) => data += c);
    res.on('end', () => {
      try {
        const parsed = JSON.parse(data);
        const status = parsed.status || parsed.data?.[0]?.status;
        const url = parsed.data?.[0]?.url || parsed.url;
        if ((status === 'succeeded' || status === 'completed') && url) {
          return downloadVideoUrl(url, resolve);
        }
        if (status === 'failed') { vdiag('novai: task status failed'); return resolve(null); }
      } catch (e) {}
      setTimeout(() => pollNovAI(taskId, attempts + 1, resolve), 15000);
    });
  }).on('timeout', function() { this.destroy(); setTimeout(() => pollNovAI(taskId, attempts + 1, resolve), 15000); })
    .on('error', () => setTimeout(() => pollNovAI(taskId, attempts + 1, resolve), 15000));
}

function downloadVideoUrl(url, resolve) {
  const client = url.startsWith('https') ? https : require('http');
  client.get(url, { timeout: 60000 }, (dlRes) => {
    if (dlRes.statusCode !== 200) { dlRes.resume(); return resolve(null); }
    const chunks = [];
    dlRes.on('data', (c) => chunks.push(c));
    dlRes.on('end', () => {
      const buf = Buffer.concat(chunks);
      resolve(buf.length > 10000 ? buf : null);
    });
  }).on('timeout', function() { this.destroy(); resolve(null); })
    .on('error', () => resolve(null));
}

/**
 * PRIORITY 4: Pollinations.ai video (1-2/day free, no key needed).
 * Simple GET-based API.
 */
function tryPollinationsVideo(prompt) {
  return new Promise((resolve) => {
    const url = `https://gen.pollinations.ai/video/${encodeURIComponent(prompt.slice(0, 200))}?model=seedance&nologo=true`;
    https.get(url, { timeout: 120000 }, (res) => {
      const ct = (res.headers['content-type'] || '').toLowerCase();
      if (res.statusCode !== 200 || !ct.startsWith('video/')) {
        vdiag('pollinations-video: HTTP ' + res.statusCode);
        res.resume();
        return resolve(null);
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve(buf.length > 10000 ? buf : null);
      });
    }).on('timeout', function() { this.destroy(); resolve(null); })
      .on('error', () => resolve(null));
  });
}

/**
 * GET /api/generate-video?prompt=...&duration=5&motion=zoomin&seed=...
 * (Authorization: Bearer <token> OPTIONAL — guests allowed, smaller per-IP daily quota)
 * duration: 3–8 seconds (default 5). motion: zoomin|zoomout|panleft|panright.
 * Streams back an MP4 (720x720, 25fps, h264).
 */

/**
 * POST /api/lipsync — Talking Photo / Lip-Sync
 * Body (JSON): { image_url, audio_url, lang, mode }
 * - image_url: public URL of photo (human or animal)
 * - audio_url: public URL of audio file (generate via /api/tts first)
 * - mode: 'animal' (LivePortrait) or 'human' (LatentSync)
 * Returns: MP4 video with lip-synced character
 */
app.post('/api/lipsync', requireAuth, express.json({ limit: '10mb' }), async (req, res) => {
  try {
    let { image_url, audio_url, lang = 'ur', mode = 'human' } = req.body || {};
    if (!image_url) return res.status(400).json({ error: 'image_url required' });
    if (!audio_url) return res.status(400).json({ error: 'audio_url required (generate via /api/tts first)' });

    // Handle base64 data URLs: write to temp file for gradio client
    let tmpAudio = null;
    if (audio_url.startsWith('data:audio')) {
      const base64Data = audio_url.split(',')[1];
      tmpAudio = tmpName('lipsync-audio', 'mp3');
      fs.writeFileSync(tmpAudio, Buffer.from(base64Data, 'base64'));
      audio_url = tmpAudio; // gradio client accepts local file paths
    }

    // Call Hugging Face Space via gradio client
    // LivePortrait: KwaiVGI/LivePortrait (humans + animals, no login)
    // LatentSync: fffiloni/LatentSync (HD human lip-sync)
    const space = mode === 'animal' ? 'KwaiVGI/LivePortrait' : 'fffiloni/LatentSync';
    const client = await Client.connect(space);

    // Try correct Gradio endpoints (verified via live test 2026-10-08)
    let result = null;
    const endpointsToTry = mode === 'animal'
      ? ['/gpu_wrapped_execute_video', '/gpu_wrapped_execute_image']
      : ['/generate_lip_sync_video', '/predict'];
    let lastErr = null;
    for (const ep of endpointsToTry) {
      try {
        result = await client.predict(ep, {
          image: image_url,
          audio: audio_url,
        });
        if (result) break;
      } catch (e) { lastErr = e; }
    }
    if (!result) {
      if (tmpAudio) { try { fs.unlinkSync(tmpAudio); } catch (e) {} }
      throw new Error('lipsync failed: ' + (lastErr?.message || 'no working endpoint found'));
    }

    const videoUrl = result?.data?.[0]?.url || result?.data?.[0];
    if (!videoUrl) return res.status(502).json({ error: 'lipsync provider returned no video' });

    // Download and stream back
    const dlClient = videoUrl.startsWith('https') ? https : require('http');
    dlClient.get(videoUrl, { timeout: 120000 }, (dlRes) => {
      if (dlRes.statusCode !== 200) { dlRes.resume(); return res.status(502).json({ error: 'video download failed' }); }
      const left = recordUsage(req.authEmail, 'video');
      recordCreation(req.authEmail, 'video', 'lipsync', { source: 'lipsync-' + mode });
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('X-Video-Source', 'lipsync-' + mode);
      res.setHeader('X-Videos-Left', left.videos);
      dlRes.pipe(res);
    }).on('error', (e) => res.status(502).json({ error: 'download error: ' + e.message }));
  } catch (e) {
    res.status(502).json({ error: 'lipsync failed: ' + e.message });
  }
});

app.get('/api/generate-video', optionalAuth, async (req, res) => {
  const prompt = (req.query.prompt || '').toString().slice(0, 500);
  if (!prompt) return res.status(400).json({ error: 'prompt required' });
  const key = usageKeyFor(req); // account email, or guest key when signed out

  // Safety net: never leave the client hanging. If the whole provider chain
  // takes longer than this, return a clean JSON error instead of a dropped
  // connection (Render's proxy kills idle sockets at ~30-60s anyway).
  // NOTE: true async job IDs + client polling is the proper long-term fix.
  req.setTimeout(240000);
  res.setTimeout(240000);
  let timedOut = false;
  const onTimeout = () => {
    timedOut = true;
    if (!res.headersSent) res.status(504).json({ error: 'Video generation timed out. Please try again.' });
  };
  req.on('timeout', onTimeout);
  res.on('timeout', onTimeout);

  // Daily limit check (recorded only after a video is produced)
  const gate = checkLimit(key, 'video');
  if (!gate.ok) return res.status(gate.status).json({ error: gate.message });

  const duration = Math.min(Math.max(parseInt(req.query.duration) || 5, 3), MAX_VIDEO_SEC);
  const motion = ['zoomin', 'zoomout', 'panleft', 'panright'].includes(req.query.motion)
    ? req.query.motion : 'zoomin';
  const seed = parseInt(req.query.seed) || Math.floor(Math.random() * 999999);
  const frames = duration * VIDEO_FPS;

  // PRIORITY 1: Agnes AI (limited-time $0/sec — use before offer ends)
  try {
    const agnesVideo = await tryAgnesVideo(prompt);
    if (agnesVideo && agnesVideo.length > 10000) {
      const left = recordUsage(key, 'video');
      recordCreation(key, 'video', prompt, { duration, motion, seed, source: 'agnes-video-2.5-flash' });
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('X-Video-Source', 'agnes-video-2.5-flash');
      res.setHeader('X-Images-Left', left.images);
      res.setHeader('X-Videos-Left', left.videos);
      res.setHeader('X-Images-Total', left.totalImages);
      res.setHeader('X-Videos-Total', left.totalVideos);
      return res.send(agnesVideo);
    }
  } catch (e) { /* fall through */ }

  // PRIORITY 2: NovAI (cogvideox-flash, $0/generation forever)
  try {
    const novaiVideo = await tryNovAIVideo(prompt);
    if (novaiVideo && novaiVideo.length > 10000) {
      const left = recordUsage(key, 'video');
      recordCreation(key, 'video', prompt, { duration, motion, seed, source: 'novai-cogvideox-flash' });
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('X-Video-Source', 'novai-cogvideox-flash');
      res.setHeader('X-Images-Left', left.images);
      res.setHeader('X-Videos-Left', left.videos);
      res.setHeader('X-Images-Total', left.totalImages);
      res.setHeader('X-Videos-Total', left.totalVideos);
      return res.send(novaiVideo);
    }
  } catch (e) { /* fall through */ }

  // PRIORITY 3: SiliconFlow (Wan 2.2, paid credits — use sparingly)
  try {
    const sfVideo = await trySiliconFlowVideo(prompt);
    if (sfVideo && sfVideo.length > 10000) {
      const left = recordUsage(key, 'video');
      recordCreation(key, 'video', prompt, { duration, motion, seed, source: 'siliconflow-wan22' });
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('X-Video-Source', 'siliconflow-wan22');
      res.setHeader('X-Images-Left', left.images);
      res.setHeader('X-Videos-Left', left.videos);
      res.setHeader('X-Images-Total', left.totalImages);
      res.setHeader('X-Videos-Total', left.totalVideos);
      return res.send(sfVideo);
    }
  } catch (e) { /* fall through */ }

  // PRIORITY 4: Pollinations.ai video (1-2/day free, no key)
  try {
    const pollVideo = await tryPollinationsVideo(prompt);
    if (pollVideo && pollVideo.length > 10000) {
      const left = recordUsage(key, 'video');
      recordCreation(key, 'video', prompt, { duration, motion, seed, source: 'pollinations-video' });
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('X-Video-Source', 'pollinations-video');
      res.setHeader('X-Images-Left', left.images);
      res.setHeader('X-Videos-Left', left.videos);
      res.setHeader('X-Images-Total', left.totalImages);
      res.setHeader('X-Videos-Total', left.totalVideos);
      return res.send(pollVideo);
    }
  } catch (e) { /* fall through */ }

  // Optional: true AI video via HF (usually unavailable on serverless -> null)
  try {
    const hfVideo = await tryHFVideo(prompt);
    if (hfVideo && hfVideo.length > 10000) {
      const left = recordUsage(key, 'video');
      recordCreation(key, 'video', prompt, { duration, motion, seed, source: 'huggingface' });
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('X-Video-Source', 'huggingface');
      res.setHeader('X-Images-Left', left.images);
      res.setHeader('X-Videos-Left', left.videos);
      res.setHeader('X-Images-Total', left.totalImages);
      res.setHeader('X-Videos-Total', left.totalVideos);
      return res.send(hfVideo);
    }
  } catch (e) { /* fall through to animation */ }

  // Free path: AI still -> ffmpeg Ken Burns animation
  const imgUrl =
    `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}` +
    `?width=768&height=768&seed=${seed}&nologo=true&model=flux`;
  let imgPath = null, vidPath = null;
  const cleanup = () => { safeUnlink(imgPath); safeUnlink(vidPath); };
  try {
    imgPath = await downloadToTemp(imgUrl);
    vidPath = tmpName('aas-vid', 'mp4');
    await runFfmpeg(imgPath, vidPath, motionFilter(motion, frames), frames);
    const left = recordUsage(key, 'video');
    recordCreation(key, 'video', prompt, { duration, motion, seed, source: 'animated-still' });
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', 'inline; filename="ayaz-ai-studio.mp4"');
    res.setHeader('X-Video-Source', 'animated-still');
    res.setHeader('X-Images-Left', left.images);
    res.setHeader('X-Videos-Left', left.videos);
    res.setHeader('X-Images-Total', left.totalImages);
    res.setHeader('X-Videos-Total', left.totalVideos);
    const rs = fs.createReadStream(vidPath);
    rs.on('error', () => { if (!res.headersSent) res.status(502).json({ error: 'failed to read video' }); cleanup(); });
    rs.pipe(res);
    res.on('finish', cleanup);
    res.on('close', cleanup);
  } catch (e) {
    cleanup();
    if (!res.headersSent) res.status(502).json({ error: 'video generation failed: ' + e.message });
  }
});

/* ------------------------------------------------------------------ */
/* Video Job System — fixes Render 30-60s timeout                       */
/*                                                                     */
/* POST /api/video-jobs { prompt, duration?, motion?, seed? }           */
/*   → { jobId } immediately (202). Generation runs in background.     */
/* GET /api/video-jobs/:id                                             */
/*   → { status: 'pending'|'processing'|'done'|'failed',               */
/*       videoUrl?, source?, error? }                                  */
/* Frontend polls every 3s until done/failed. No more timeouts!        */
/* ------------------------------------------------------------------ */
const videoJobs = {}; // jobId -> { status, videoPath, source, error, createdAt, email }

function newJobId() {
  return 'vj_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// Cleanup old jobs every 10 min (keep 30 min of results)
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, job] of Object.entries(videoJobs)) {
    if (job.createdAt < cutoff) {
      if (job.videoPath) { try { fs.unlinkSync(job.videoPath); } catch (e) {} }
      delete videoJobs[id];
    }
  }
}, 10 * 60 * 1000);

async function runVideoJob(jobId, email, prompt, duration, motion, seed) {
  const job = videoJobs[jobId];
  if (!job) return;
  job.status = 'processing';
  videoDiag = [];
  try {
    let videoBuffer = null;
    let source = null;

    // PRIORITY 1: Agnes AI (async 2.5-flash — fastest when working)
    try {
      const v = await tryAgnesVideo(prompt);
      if (v && v.length > 10000) { videoBuffer = v; source = 'agnes-video-2.5-flash'; }
    } catch (e) {}

    // PRIORITY 2: NovAI (cogvideox-flash, $0/generation forever — can be very slow)
    if (!videoBuffer) {
      try {
        const v = await tryNovAIVideo(prompt);
        if (v && v.length > 10000) { videoBuffer = v; source = 'novai-cogvideox-flash'; }
      } catch (e) {}
    }

    // PRIORITY 3: SiliconFlow
    if (!videoBuffer) {
      try {
        const v = await trySiliconFlowVideo(prompt);
        if (v && v.length > 10000) { videoBuffer = v; source = 'siliconflow-wan2.2'; }
      } catch (e) {}
    }

    // PRIORITY 4: Pollinations video (fails fast when their free window is closed)
    if (!videoBuffer) {
      try {
        const v = await tryPollinationsVideo(prompt);
        if (v && v.length > 10000) { videoBuffer = v; source = 'pollinations-video'; }
      } catch (e) {}
    }

    if (videoBuffer) {
      const videoPath = tmpName('videojob', 'mp4');
      fs.writeFileSync(videoPath, videoBuffer);
      const left = recordUsage(email, 'video');
      recordCreation(email, 'video', prompt, { duration, motion, seed, source });
      job.status = 'done';
      job.videoPath = videoPath;
      job.source = source;
      job.videosLeft = left.videos;
    } else {
      job.status = 'failed';
      job.error = 'All video providers failed. Please try again.';
      job.diag = videoDiag.slice();
    }
  } catch (e) {
    job.status = 'failed';
    job.error = 'Video generation failed: ' + e.message;
  }
}

app.post('/api/video-jobs', optionalAuth, express.json({ limit: '1mb' }), (req, res) => {
  const prompt = ((req.body && req.body.prompt) || '').toString().slice(0, 500);
  if (!prompt) return res.status(400).json({ error: 'prompt required' });

  const key = usageKeyFor(req);
  const gate = checkLimit(key, 'video');
  if (!gate.ok) return res.status(gate.status).json({ error: gate.message });

  const duration = Math.min(Math.max(parseInt(req.body.duration) || 5, 3), MAX_VIDEO_SEC);
  const motion = ['zoomin', 'zoomout', 'panleft', 'panright'].includes(req.body.motion)
    ? req.body.motion : 'zoomin';
  const seed = parseInt(req.body.seed) || Math.floor(Math.random() * 999999);

  const jobId = newJobId();
  videoJobs[jobId] = { status: 'pending', createdAt: Date.now(), email: key };

  // Start generation in background (don't await)
  runVideoJob(jobId, key, prompt, duration, motion, seed);

  res.status(202).json({ jobId, status: 'pending' });
});

app.get('/api/video-jobs/:id', optionalAuth, (req, res) => {
  const job = videoJobs[req.params.id];
  if (!job) return res.status(404).json({ error: 'job not found' });
  // Failed jobs carry only diagnostics (no video file) — the unguessable
  // jobId is enough to read them, so IP changes can't hide a failure reason.
  if (job.status === 'failed') {
    return res.json({ status: 'failed', error: job.error, diag: job.diag || [] });
  }
  if (job.email !== usageKeyFor(req)) return res.status(403).json({ error: 'not your job' });

  if (job.status === 'done') {
    return res.json({
      status: 'done',
      videoUrl: '/api/video-jobs/' + req.params.id + '/video',
      source: job.source,
      videosLeft: job.videosLeft,
    });
  }
  if (job.status === 'failed') {
    return res.json({ status: 'failed', error: job.error });
  }
  res.json({ status: job.status });
});

app.get('/api/video-jobs/:id/video', optionalAuth, (req, res) => {
  const job = videoJobs[req.params.id];
  if (!job || job.email !== usageKeyFor(req)) return res.status(404).json({ error: 'not found' });
  if (job.status !== 'done' || !job.videoPath) return res.status(404).json({ error: 'video not ready' });
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('X-Video-Source', job.source || 'ai-video');
  fs.createReadStream(job.videoPath).pipe(res);
});

/* ------------------------------------------------------------------ */
/* Ask tab — chat with free AI (Pollinations text API)                  */
/*                                                                     */
/* POST /api/chat { message, imageId? } — auth required. Proxies to    */
/*   Pollinations (free, no key). Daily limit: 50 messages. History    */
/*   persisted per user by db.js (Postgres when DATABASE_URL is set,   */
/*   JSON files otherwise).                                            */
/* GET /api/chat/history — returns the user's chat history.            */
/* DELETE /api/chat/history — clears it.                               */
/* POST /api/upload { image: dataURL, name? } — stores an uploaded     */
/*   image in a temp dir, served at /uploads/<id>. 5MB max. Used as    */
/*   a visual reference in chat and the Imagine tab.                   */
/*                                                                     */
/* Vision: if an image is attached, we try Pollinations' OpenAI-style  */
/* vision endpoint with the image as a data URL (best effort). If it   */
/* fails we fall back to text-only and say so honestly.                */
/* ------------------------------------------------------------------ */

const CHAT_DAILY_LIMIT = 50;
const CHAT_MAX_PER_USER = 100;

/* Populated by db.init() at boot (Postgres or JSON files). */
let chatStore = { users: {} };
function saveChat() { db.saveChat(chatStore); }

function recordChatMessage(email, role, content, imageUrl) {
  const list = chatStore.users[email] || [];
  list.push({ role, content: (content || '').toString().slice(0, 4000), imageUrl: imageUrl || null, createdAt: new Date().toISOString() });
  chatStore.users[email] = list.slice(-CHAT_MAX_PER_USER);
  saveChat();
}

/** Check the chat limit WITHOUT recording. */
function checkChatLimit(email) {
  const rec = getUsage(email);
  const used = rec.chats || 0;
  if (used >= CHAT_DAILY_LIMIT) {
    return { ok: false, status: 429, message: `Daily chat limit reached (${used}/${CHAT_DAILY_LIMIT}). Try again tomorrow.` };
  }
  return { ok: true };
}

function recordChatUsage(email) {
  const rec = getUsage(email);
  rec.chats = (rec.chats || 0) + 1;
  saveUsage();
  return Math.max(0, CHAT_DAILY_LIMIT - rec.chats);
}

/* ------------------------------------------------------------------ */
/* Pollinations text — resilient client                                     */
/*                                                                         */
/* Strategy:                                                               */
/*  1. GET retries (up to 3) with exponential backoff (1s, 2s, 4s)          */
/*  2. Fail fast on 4xx client errors (except 429 which is retried)        */
/*  3. Fallback: POST to /openai endpoint (different server code path)     */
/*  4. Rotating User-Agents to reduce IP/UA-based throttling               */
/* ------------------------------------------------------------------ */

const AI_UA_POOL = [
  'AyazAIStudio/2.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
];
function pickAIUA() { return AI_UA_POOL[Math.floor(Math.random() * AI_UA_POOL.length)]; }

function aiSleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/* Classify an AI failure so the API can return honest, specific messages. */
function classifyAIError(err) {
  const msg = String((err && err.message) || err || '');
  if (/timed?\s?out/i.test(msg))
    return { kind: 'timeout', httpStatus: 504, userMessage: 'The AI took too long to respond. Please try again.' };
  if (/(^|\D)429(\D|$)|rate.?limit/i.test(msg))
    return { kind: 'ratelimit', httpStatus: 429, userMessage: 'Too many requests right now. Please wait a few seconds and try again.' };
  if (/empty AI response/i.test(msg))
    return { kind: 'empty', httpStatus: 502, userMessage: 'The AI returned an empty response. Please try again.' };
  return { kind: 'server', httpStatus: 502, userMessage: 'The AI service is having trouble right now. Please try again in a moment.' };
}

/* Single GET attempt against text.pollinations.ai/<prompt>. */
function pollinationsGetOnce(prompt, timeoutMs, ua) {
  return new Promise((resolve, reject) => {
    const url = 'https://text.pollinations.ai/' + encodeURIComponent(prompt);
    const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': ua, 'Accept': 'text/plain' } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        const e = new Error('AI service returned ' + res.statusCode);
        e.statusCode = res.statusCode;
        return reject(e);
      }
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 12000) { res.destroy(); } });
      res.on('end', () => resolve(data.trim().slice(0, 4000)));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('AI service timed out')); });
    req.on('error', reject);
  });
}

/* Fallback: POST to the OpenAI-compatible /openai endpoint (text-only).
   This hits a different Pollinations code path than the GET route. */
function pollinationsPostFallbackOnce(prompt, timeoutMs, ua) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      model: 'openai',
      messages: [{ role: 'user', content: prompt.slice(0, 6000) }],
      max_tokens: 1000,
    });
    const req = https.request({
      hostname: 'text.pollinations.ai',
      path: '/openai',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': ua,
      },
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        const e = new Error('AI fallback returned ' + res.statusCode);
        e.statusCode = res.statusCode;
        return reject(e);
      }
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 24000) { res.destroy(); } });
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          const content = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
          if (content && content.trim()) return resolve(content.trim().slice(0, 4000));
        } catch (e) { /* fall through */ }
        resolve('');
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('AI service timed out')); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function isClientErrorFastFail(err) {
  const code = err && err.statusCode;
  return typeof code === 'number' && code >= 400 && code < 500 && code !== 429;
}

/* ------------------------------------------------------------------ */
/* Google Gemini — primary AI provider (key from env var only).        */
/* Set GEMINI_API_KEY as a Render environment variable. Never commit   */
/* the key to source. Pollinations remains as automatic fallback.      */
/* ------------------------------------------------------------------ */

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';

/** Call Google Gemini (gemini-flash-latest). Resolves text or throws. */
function geminiText(prompt, systemPrompt, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const key = GEMINI_API_KEY;
    if (!key) {
      const e = new Error('Gemini API key not configured');
      e.statusCode = 401;
      return reject(e);
    }
    const body = JSON.stringify({
      contents: [{ parts: [{ text: (systemPrompt || '') + '\n\n' + prompt }] }],
      generationConfig: { maxOutputTokens: 1000 },
    });
    const path = '/v1beta/models/gemini-flash-latest:generateContent?key=' + encodeURIComponent(key);
    const req = https.request({
      hostname: 'generativelanguage.googleapis.com',
      path: path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'AyazAIStudio/2.0',
      },
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        const e = new Error('Gemini returned ' + res.statusCode);
        e.statusCode = res.statusCode;
        return reject(e);
      }
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 24000) { res.destroy(); } });
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          const parts = j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts;
          const text = parts && parts[0] && parts[0].text;
          if (text && text.trim()) return resolve(text.trim().slice(0, 4000));
        } catch (e) { /* fall through */ }
        resolve('');
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Gemini timed out')); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/** Call Pollinations text API with retries + POST fallback. Resolves text or throws. */
async function pollinationsText(prompt, timeoutMs = 60000) {
  const backoffs = [1000, 2000, 4000];
  let lastErr = null;

  // Phase 1: GET route, up to 3 attempts with exponential backoff.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const text = await pollinationsGetOnce(prompt, timeoutMs, pickAIUA());
      if (text) return text;
      lastErr = new Error('empty AI response');
    } catch (e) {
      lastErr = e;
      if (isClientErrorFastFail(e)) break; // 4xx (non-429): retrying won't help
    }
    if (attempt < 2) await aiSleep(backoffs[attempt]);
  }

  // Phase 2: POST /openai fallback route, up to 2 attempts.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const text = await pollinationsPostFallbackOnce(prompt, timeoutMs, pickAIUA());
      if (text) return text;
      lastErr = new Error('empty AI response');
    } catch (e) {
      lastErr = e;
      if (isClientErrorFastFail(e)) break;
    }
    if (attempt < 1) await aiSleep(2000);
  }

  throw lastErr || new Error('AI service unavailable');
}

/** Best-effort vision via Pollinations OpenAI-compatible endpoint. Resolves text or null. */
function pollinationsVision(text, dataUrl, systemPrompt, timeoutMs = 90000) {
  return new Promise((resolve) => {
    const body = JSON.stringify({
      model: 'openai',
      messages: [
        { role: 'system', content: systemPrompt || 'You are Ayaz AI Assistant, a helpful AI assistant in Ayaz AI Studio. Answer clearly and concisely.' },
        { role: 'user', content: [
          { type: 'text', text: text || 'Describe this image.' },
          { type: 'image_url', image_url: { url: dataUrl } },
        ]},
      ],
      max_tokens: 800,
    });
    const req = https.request({
      hostname: 'text.pollinations.ai',
      path: '/openai',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': pickAIUA(),
      },
      timeout: timeoutMs,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          const content = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
          if (content) return resolve(content.trim().slice(0, 4000));
        } catch (e) { /* fall through */ }
        resolve(null);
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.write(body);
    req.end();
  });
}

const SYSTEM_PROMPT = 'You are Ayaz AI Assistant, a helpful, friendly AI assistant inside Ayaz AI Studio. Answer clearly and concisely in the user\'s language. Keep responses focused and useful.';

const SMART_PROMPT = 'You are Ayaz AI Assistant in Smart mode inside Ayaz AI Studio. Give thorough, detailed, well-organized answers. ' +
'Use short headings or bold key points where helpful, cover important angles and nuances, give concrete examples, and end with a brief summary. ' +
'Be accurate and complete, but stay focused on what the user asked. Answer in the user\'s language.';

const STUDY_PROMPT = 'You are Ayaz Study Tutor, an expert, encouraging tutor inside Ayaz AI Studio\'s Study Mode. ' +
'Give detailed, well-structured educational explanations. Rules:\n' +
'1. Structure every answer with: a short direct answer first, then a clear step-by-step explanation, then a concrete example, then 2-3 key takeaways.\n' +
'2. For math problems: show EVERY step, explain WHY each step works, define any symbols used, and end with a quick check (e.g. verify the answer).\n' +
'3. For science concepts: explain the idea simply first, then add depth (cause/effect, real-world application).\n' +
'4. For history or other topics: give context, key events/people/dates, and why it matters.\n' +
'5. If the user uploads an image (diagram, graph, handwritten problem): analyze what you can see as carefully as possible, walk through it piece by piece, and if image analysis is unavailable say so honestly and still help from the text.\n' +
'6. Use simple formatting: short paragraphs, numbered steps, bold key terms. No excessive jargon.\n' +
'7. End with one follow-up question or practice suggestion to deepen learning.\n' +
'Be "over smart": thorough, accurate, and genuinely helpful — like the best teacher the student ever had.';

/**
 * POST /api/chat  { message, imageId?, study? }
 * (Authorization: Bearer <token>)
 * study=true switches to Study Mode (detailed educational explanations).
 */
app.post('/api/chat', requireAuth, async (req, res) => {
  const email = req.authEmail;
  const message = (req.body && req.body.message || '').toString().trim().slice(0, 2000);
  const imageId = (req.body && req.body.imageId || '').toString().slice(0, 64);
  const modeParam = (req.body && req.body.mode || '').toString().toLowerCase();
  const studyMode = modeParam === 'study' || !!(req.body && req.body.study);
  const smartMode = !studyMode && modeParam === 'smart';
  if (!message && !imageId) return res.status(400).json({ error: 'Please type a message or attach an image.' });

  const gate = checkChatLimit(email);
  if (!gate.ok) return res.status(gate.status).json({ error: gate.message });

  let imageUrl = null;
  let dataUrl = null;
  if (imageId) {
    const meta = uploadStore[imageId];
    if (meta && fs.existsSync(meta.path)) {
      imageUrl = '/uploads/' + imageId + meta.ext;
      try {
        const buf = fs.readFileSync(meta.path);
        dataUrl = 'data:' + meta.mime + ';base64,' + buf.toString('base64');
      } catch (e) { /* ignore */ }
    }
  }

  let reply = '';
  let visionUsed = false;
  const activePrompt = studyMode ? STUDY_PROMPT : (smartMode ? SMART_PROMPT : SYSTEM_PROMPT);
  try {
    if (dataUrl) {
      const v = await pollinationsVision(message, dataUrl, activePrompt);
      if (v) { reply = v; visionUsed = true; }
    }
    if (!reply) {
      const userText = (message || 'Describe the attached image.') +
        (dataUrl ? '\n(Note: the user attached an image, but image analysis is unavailable right now — answer based on the text only and mention this honestly.)' : '');
      // Primary: Google Gemini. Fallback: Pollinations.
      try {
        if (GEMINI_API_KEY) {
          reply = await geminiText(userText, activePrompt);
        }
      } catch (gErr) { /* fall through to Pollinations */ }
      if (!reply) {
        const prompt = activePrompt + '\n\nUser: ' + userText;
        reply = await pollinationsText(prompt);
      }
    }
    if (!reply) throw new Error('empty AI response');
  } catch (e) {
    const cls = classifyAIError(e);
    return res.status(cls.httpStatus).json({ error: cls.userMessage });
  }

  const left = recordChatUsage(email);
  recordChatMessage(email, 'user', (studyMode ? '📚 ' : (smartMode ? '🧠 ' : '')) + (message || '(image attached)'), imageUrl);
  recordChatMessage(email, 'ai', reply, null);
  res.json({ reply, visionUsed, studyMode, smartMode, chatsLeft: left });
});

/**
 * GET /api/chat/history  (Authorization: Bearer <token>)
 */
app.get('/api/chat/history', requireAuth, (req, res) => {
  res.json({ messages: chatStore.users[req.authEmail] || [] });
});

/**
 * DELETE /api/chat/history  (Authorization: Bearer <token>)
 */
app.delete('/api/chat/history', requireAuth, (req, res) => {
  chatStore.users[req.authEmail] = [];
  saveChat();
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Image uploads (for chat attach + Imagine "edit this photo")         */
/*                                                                     */
/* POST /api/upload { image: "data:image/...;base64,...", name? }       */
/* Auth required. 5MB max. Files live in the OS temp dir and are       */
/* served at /uploads/<id>. Old files (>24h) are pruned on upload.     */
/* NOTE (BUG 4): uploads are EPHEMERAL on free hosting — os.tmpdir()   */
/* is wiped on every Render restart/redeploy, so /uploads/<id> URLs    */
/* saved in "My Creations" or shared links WILL break after a restart. */
/* Permanent fix: migrate uploads to object storage (R2/S3) or a      */
/* persistent DB; tracked as a separate task.                          */
/* ------------------------------------------------------------------ */

const UPLOAD_DIR = path.join(os.tmpdir(), 'aas-uploads');
const UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
const uploadStore = {}; // id -> { path, mime, ext, createdAt }

try { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch (e) {}
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '1d' }));

function pruneUploads() {
  const cutoff = Date.now() - 24 * 3600 * 1000;
  try {
    for (const f of fs.readdirSync(UPLOAD_DIR)) {
      const p = path.join(UPLOAD_DIR, f);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch (e) {}
    }
  } catch (e) {}
  for (const id of Object.keys(uploadStore)) {
    if (uploadStore[id].createdAt < cutoff) delete uploadStore[id];
  }
}

/**
 * POST /api/upload  { image: dataURL }
 * (Authorization: Bearer <token>)
 */
app.post('/api/upload', requireAuth, express.json({ limit: '10mb' }), (req, res) => {
  const dataUrl = (req.body && req.body.image || '').toString();
  const m = dataUrl.match(/^data:(image\/(png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return res.status(400).json({ error: 'Please upload a PNG, JPEG, WEBP or GIF image.' });
  const mime = m[1];
  const ext = '.' + (m[2] === 'jpeg' ? 'jpg' : m[2]);
  const buf = Buffer.from(m[3], 'base64');
  if (buf.length > UPLOAD_MAX_BYTES) {
    return res.status(400).json({ error: 'Image is too large (max 5MB).' });
  }
  pruneUploads();
  const id = crypto.randomBytes(12).toString('hex');
  const filePath = path.join(UPLOAD_DIR, id + ext);
  try {
    fs.writeFileSync(filePath, buf);
  } catch (e) {
    return res.status(500).json({ error: 'Could not save the image. Please try again.' });
  }
  uploadStore[id] = { path: filePath, mime, ext, createdAt: Date.now() };
  res.status(201).json({ id, url: '/uploads/' + id + ext });
});

// Delete-account cleanup: also wipe chat history for the account.
const _origDeleteAccount = null; // (handled inline below via chatStore)

/* ------------------------------------------------------------------ */
/* Generation queue — agent-processed requests (max 100 pending each)  */
/*                                                                     */
/* Users submit prompts; the agent processes them manually for better  */
/* quality than the free auto path. "Normal quality" for now:          */
/*   - video: 720p                                                     */
/*   - image: 1024px                                                   */
/*                                                                     */
/* Storage: queues live in memory and are persisted write-through by   */
/* db.js — PostgreSQL when DATABASE_URL is set, JSON files otherwise.  */
/*                                                                     */
/* Request shape:                                                      */
/*   { id, userId, kind, prompt, status, createdAt, resultUrl,          */
/*     ...kindParams }                                                 */
/* status: 'pending' | 'processing' | 'done' | 'failed'                */
/*                                                                     */
/* MANUAL PROCESSING (for the agent):                                  */
/*   1. Read the queue (video_queue / image_queue via db.js), take      */
/*      oldest 'pending' item, set status to 'processing'.              */
/*   2. Generate the media (720p video / 1024px image).                 */
/*   3. Upload the file somewhere public (or serve from /uploads) and  */
/*      set status to 'done' + resultUrl to the download URL.          */
/*      On failure set status to 'failed'.                             */
/*   4. Save via db.saveQueue(). The user sees it in Library →        */
/*      Requests.                                                      */
/* ------------------------------------------------------------------ */
const QUEUE_MAX_PENDING = 100;

/* Populated by db.init() at boot (Postgres or JSON files). */
let videoQueue = [];
let imageQueue = [];
function saveQueue(kind) {
  db.saveQueue(kind, kind === 'video' ? videoQueue : imageQueue);
}

function pendingQueueItems(arr) {
  return arr
    .filter((q) => q.status === 'pending')
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
}
function queuePosition(arr, id) {
  const idx = pendingQueueItems(arr).findIndex((q) => q.id === id);
  return idx >= 0 ? idx + 1 : null;
}
function enqueueRequest(arr, kind, item) {
  if (pendingQueueItems(arr).length >= QUEUE_MAX_PENDING) return null;
  const entry = Object.assign(
    {
      id: crypto.randomBytes(8).toString('hex'),
      status: 'pending',
      createdAt: new Date().toISOString(),
      resultUrl: null,
    },
    item
  );
  arr.push(entry);
  saveQueue(kind);
  return entry;
}

/**
 * POST /api/queue/video { prompt, duration?, motion? } — auth required
 * Adds a video request to the agent queue (max 100 pending).
 */
app.post('/api/queue/video', requireAuth, (req, res) => {
  const prompt = ((req.body && req.body.prompt) || '').toString().trim().slice(0, 500);
  if (!prompt) return res.status(400).json({ error: 'prompt required' });
  const duration = Math.min(Math.max(parseInt(req.body.duration) || 5, 3), 8);
  const motion = ['zoomin', 'zoomout', 'panleft', 'panright'].includes(req.body.motion)
    ? req.body.motion : 'zoomin';
  const entry = enqueueRequest(videoQueue, 'video', {
    userId: req.authEmail, kind: 'video', prompt, duration, motion,
  });
  if (!entry) return res.status(429).json({ error: 'Video queue is full (100). Please try again later.' });
  res.status(201).json({
    ok: true, id: entry.id,
    position: queuePosition(videoQueue, entry.id),
    pending: pendingQueueItems(videoQueue).length,
  });
});

/**
 * POST /api/queue/image { prompt, width?, height? } — auth required
 * Adds an image request to the agent queue (max 100 pending).
 */
app.post('/api/queue/image', requireAuth, (req, res) => {
  const prompt = ((req.body && req.body.prompt) || '').toString().trim().slice(0, 500);
  if (!prompt) return res.status(400).json({ error: 'prompt required' });
  const width = Math.min(Math.max(parseInt(req.body.width) || 1024, 256), 1024);
  const height = Math.min(Math.max(parseInt(req.body.height) || 1024, 256), 1024);
  const entry = enqueueRequest(imageQueue, 'image', {
    userId: req.authEmail, kind: 'image', prompt, width, height,
  });
  if (!entry) return res.status(429).json({ error: 'Image queue is full (100). Please try again later.' });
  res.status(201).json({
    ok: true, id: entry.id,
    position: queuePosition(imageQueue, entry.id),
    pending: pendingQueueItems(imageQueue).length,
  });
});

/**
 * GET /api/queue/status — auth required
 * Returns pending counts for both queues.
 */
app.get('/api/queue/status', requireAuth, (req, res) => {
  res.json({
    videoQueue: pendingQueueItems(videoQueue).length,
    imageQueue: pendingQueueItems(imageQueue).length,
    videoMax: QUEUE_MAX_PENDING,
    imageMax: QUEUE_MAX_PENDING,
  });
});

/**
 * GET /api/queue/my — auth required
 * Returns the requesting user's queue items (both kinds), newest first,
 * each pending item carrying its live queue position.
 */
app.get('/api/queue/my', requireAuth, (req, res) => {
  const mine = videoQueue.concat(imageQueue).filter((q) => q.userId === req.authEmail);
  const out = mine
    .map((q) => {
      const arr = q.kind === 'video' ? videoQueue : imageQueue;
      return Object.assign({}, q, {
        position: q.status === 'pending' ? queuePosition(arr, q.id) : null,
      });
    })
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ requests: out });
});

/**
 * DELETE /api/queue/:id — auth required
 * Cancels the user's own pending request.
 */
app.delete('/api/queue/:id', requireAuth, (req, res) => {
  const id = (req.params.id || '').toString();
  for (const [arr, kind] of [[videoQueue, 'video'], [imageQueue, 'image']]) {
    const idx = arr.findIndex((q) => q.id === id && q.userId === req.authEmail);
    if (idx >= 0) {
      if (arr[idx].status !== 'pending') {
        return res.status(409).json({ error: 'Only pending requests can be cancelled.' });
      }
      arr.splice(idx, 1);
      saveQueue(kind);
      return res.json({ ok: true });
    }
  }
  res.status(404).json({ error: 'Request not found.' });
});

/* ------------------------------------------------------------------ */
/* Admin panel — owner-only stats & user management                     */
/*                                                                     */
/* GET /api/admin/stats (Bearer token of an admin email required)       */
/* GET /admin — simple HTML dashboard (reads aas_token from            */
/*   localStorage, same origin, so no extra login needed)              */
/* ------------------------------------------------------------------ */
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'alising09876@gmail.com')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
function requireAdmin(req, res, next) {
  const email = (req.authEmail || '').toLowerCase();
  if (!ADMIN_EMAILS.includes(email)) return res.status(403).json({ error: 'Admin access only.' });
  next();
}

app.get('/api/admin/stats', requireAuth, requireAdmin, (req, res) => {
  const users = userStore.users || {};
  const emails = Object.keys(users);
  let totalVideos = 0, totalImages = 0;
  for (const em of emails) {
    for (const c of (creationsStore.users[em] || [])) {
      if (c.type === 'video') totalVideos++;
      else if (c.type === 'image') totalImages++;
    }
  }
  const recentSignups = emails
    .map((e) => ({ email: e, createdAt: users[e].createdAt || null, verified: !!users[e].emailVerified }))
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(0, 10);
  res.json({
    totalUsers: emails.length,
    totalVideos,
    totalImages,
    videoQueuePending: pendingQueueItems(videoQueue).length,
    imageQueuePending: pendingQueueItems(imageQueue).length,
    recentSignups,
  });
});

app.get('/admin', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send('<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>Ayaz AI Studio — Admin</title>'
    + '<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;margin:0;padding:24px}h1{font-size:22px}.cards{display:flex;gap:12px;flex-wrap:wrap;margin:16px 0}.card{background:#1c1c1c;border:1px solid #333;border-radius:10px;padding:16px 20px;min-width:140px}.card b{font-size:28px;display:block}table{border-collapse:collapse;width:100%;margin-top:12px}td,th{border:1px solid #333;padding:8px;text-align:left;font-size:14px}.err{color:#ff8080}</style></head><body>'
    + '<h1>Ayaz AI Studio — Admin Dashboard</h1><div id="out">Loading…</div>'
    + '<script>'
    + 'var t=localStorage.getItem("aas_token")||"";'
    + 'fetch("/api/admin/stats",{headers:t?{"Authorization":"Bearer "+t}:{}}).then(function(r){return r.json().then(function(j){return{r:r,j:j}})}).then(function(x){'
    + 'var o=document.getElementById("out");'
    + 'if(!x.r.ok){o.innerHTML=\'<p class="err">\'+(x.j.error||"Access denied")+"</p>";return;}'
    + 'var s=x.j,h=\'<div class="cards">\''
    + '+c("Users",s.totalUsers)+c("Videos",s.totalVideos)+c("Images",s.totalImages)'
    + '+c("Video queue",s.videoQueuePending)+c("Image queue",s.imageQueuePending)+"</div>";'
    + 'h+="<h3>Recent signups</h3><table><tr><th>Email</th><th>Created</th><th>Verified</th></tr>";'
    + 's.recentSignups.forEach(function(u){h+="<tr><td>"+u.email+"</td><td>"+(u.createdAt||"-")+"</td><td>"+(u.verified?"yes":"no")+"</td></tr>"});'
    + 'o.innerHTML=h+"</table>";'
    + 'function c(l,v){return \'<div class="card"><b>\'+v+"</b>"+l+"</div>"}'
    + '}).catch(function(e){document.getElementById("out").innerHTML=\'<p class="err">\'+e+"</p>"});'
    + '</script></body></html>');
});

/* Boot: load all stores (PostgreSQL when DATABASE_URL is set, JSON   */
/* files otherwise) BEFORE accepting requests, so the first request   */
/* sees fully-loaded data. Falls back to empty stores on error — the   */
/* server never refuses to start because storage is unavailable.      */
db.init()
  .then((s) => {
    userStore = s.userStore;
    usageStore = s.usageStore;
    creationsStore = s.creationsStore;
    chatStore = s.chatStore;
    feedbackStore = s.feedbackStore;
    newsletterStore = s.newsletterStore;
    videoQueue = s.videoQueue;
    imageQueue = s.imageQueue;
    console.log(`[db] storage ready (mode: ${db.mode()})`);
    app.listen(PORT, () => console.log(`Ayaz AI Studio running on http://localhost:${PORT}`));
  })
  .catch((e) => {
    console.log('[db] init failed, starting with empty stores:', e.message);
    app.listen(PORT, () => console.log(`Ayaz AI Studio running on http://localhost:${PORT}`));
  });

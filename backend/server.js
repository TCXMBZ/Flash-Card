'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || '/data/flashcard.db';
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(__dirname, '..', 'app'));
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET environment variable is required');
}
const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;

let nodemailer = null;
try {
  nodemailer = require('nodemailer');
} catch {
  // Optional on host if only running inside Docker
}

class HttpError extends Error {
  constructor(status, message, code = 'ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function initDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      full_name TEXT,
      student_id TEXT,
      target_exam TEXT DEFAULT 'TOEIC & IT Vocab',
      is_verified INTEGER DEFAULT 0,
      verify_code TEXT,
      verify_expires_at TEXT,
      verify_attempts INTEGER DEFAULT 0,
      token_version INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS categories (
      category_id INTEGER PRIMARY KEY,
      category_name TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS flashcards (
      card_id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      category_id INTEGER,
      vocab_word TEXT NOT NULL,
      part_of_speech TEXT,
      meaning_th TEXT NOT NULL,
      example_sentence TEXT,
      is_remembered INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS quizzes (
      quiz_id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      category_id INTEGER,
      score INTEGER NOT NULL DEFAULT 0,
      total_questions INTEGER NOT NULL DEFAULT 5,
      tested_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS quiz_answers (
      answer_id INTEGER PRIMARY KEY AUTOINCREMENT,
      quiz_id INTEGER NOT NULL,
      card_id INTEGER NOT NULL,
      selected_choice TEXT NOT NULL,
      is_correct INTEGER NOT NULL
    );
  `);

  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('is_verified')) {
    db.exec('ALTER TABLE users ADD COLUMN is_verified INTEGER DEFAULT 1;');
    db.exec('ALTER TABLE users ADD COLUMN verify_code TEXT;');
    db.exec('ALTER TABLE users ADD COLUMN verify_expires_at TEXT;');
  }
  if (!cols.includes('verify_attempts')) {
    db.exec('ALTER TABLE users ADD COLUMN verify_attempts INTEGER DEFAULT 0;');
  }
  if (!cols.includes('token_version')) {
    db.exec('ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 1;');
  }

  const seedCategory = db.prepare(
    'INSERT OR IGNORE INTO categories (category_id, category_name) VALUES (?, ?)'
  );
  seedCategory.run(1, 'TOEIC');
  seedCategory.run(2, 'IT Vocab');
  seedCategory.run(3, 'General English');

  return db;
}

const db = initDatabase(DB_PATH);

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, hashHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hashHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function signJwt(userId, tokenVersion = 1) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ sub: userId, ver: tokenVersion, iat: now, exp: now + TOKEN_TTL_SECONDS })
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', JWT_SECRET)
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${sig}`;
}

function verifyJwt(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', JWT_SECRET)
    .update(`${header}.${payload}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.sub || typeof data.exp !== 'number' || data.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function sanitizeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    full_name: row.full_name,
    student_id: row.student_id,
    target_exam: row.target_exam,
    created_at: row.created_at,
  };
}

function formatCard(row) {
  if (!row) return null;
  return {
    card_id: row.card_id,
    user_id: row.user_id,
    category_id: row.category_id,
    vocab_word: row.vocab_word,
    part_of_speech: row.part_of_speech,
    meaning_th: row.meaning_th,
    example_sentence: row.example_sentence,
    is_remembered: Boolean(row.is_remembered),
    created_at: row.created_at,
  };
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function authenticate(req) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    throw new HttpError(401, 'Missing or invalid Authorization header');
  }
  const payload = verifyJwt(authHeader.slice(7).trim());
  if (!payload) {
    throw new HttpError(401, 'Invalid or expired token');
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
  if (!user || !user.is_verified || (payload.ver || 1) !== (user.token_version || 1)) {
    throw new HttpError(401, 'Invalid or expired token');
  }
  return user;
}

function getOwnedCard(cardId, userId) {
  const card = db.prepare('SELECT * FROM flashcards WHERE card_id = ?').get(cardId);
  if (!card) throw new HttpError(404, 'Flashcard not found');
  if (card.user_id !== userId) throw new HttpError(403, 'Forbidden');
  return card;
}

function validateCardInput(item) {
  if (!item || typeof item !== 'object') {
    throw new HttpError(400, 'Invalid card payload');
  }
  const vocabWord = typeof item.vocab_word === 'string' ? item.vocab_word.trim() : '';
  const meaningTh = typeof item.meaning_th === 'string' ? item.meaning_th.trim() : '';
  if (!vocabWord || !meaningTh) {
    throw new HttpError(400, 'vocab_word and meaning_th are required');
  }
  return {
    category_id: item.category_id != null ? Number(item.category_id) : null,
    vocab_word: vocabWord,
    part_of_speech: item.part_of_speech != null ? String(item.part_of_speech).trim() : null,
    meaning_th: meaningTh,
    example_sentence: item.example_sentence != null ? String(item.example_sentence).trim() : null,
    is_remembered: item.is_remembered ? 1 : 0,
  };
}

function generateOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

async function sendVerifyEmail(toEmail, code, purpose = 'verify') {
  const user = process.env.SMTP_USER || '';
  const pass = process.env.SMTP_PASS || '';
  if (!user || !pass || !nodemailer) {
    console.log(`[DEV] ${purpose === 'reset' ? 'Reset' : 'Verify'} code for ${toEmail}: ${code}`);
    return;
  }
  const port = Number(process.env.SMTP_PORT) || 465;
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port,
    secure: port === 465,
    auth: { user, pass },
  });
  const isReset = purpose === 'reset';
  await transporter.sendMail({
    from: process.env.SMTP_FROM || `Student Vocab <${user}>`,
    to: toEmail,
    subject: isReset ? 'รหัสรีเซ็ตรหัสผ่าน Student Vocab' : 'รหัสยืนยันอีเมล Student Vocab',
    text: `${isReset ? 'รหัสรีเซ็ตรหัสผ่าน' : 'รหัสยืนยัน'}ของคุณคือ: ${code} (หมดอายุใน 10 นาที)`,
    html: `<p>${isReset ? 'รหัสรีเซ็ตรหัสผ่าน' : 'รหัสยืนยัน'}ของคุณคือ: <strong style="font-size:20px;letter-spacing:3px;">${code}</strong></p><p>รหัสนี้หมดอายุใน 10 นาที</p>`,
  });
}

const OTP_MAX_ATTEMPTS = 5;
const OTP_COOLDOWN_MS = 60 * 1000;

function verifyUserOtp(user, code) {
  if (!user || !user.verify_code || !user.verify_expires_at) {
    throw new HttpError(400, 'Invalid verification code', 'INVALID_CODE');
  }
  if (Date.now() > Date.parse(user.verify_expires_at)) {
    throw new HttpError(400, 'Verification code expired', 'CODE_EXPIRED');
  }
  const expected = Buffer.from(user.verify_code);
  const actual = Buffer.from(code);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    const attempts = (user.verify_attempts || 0) + 1;
    if (attempts >= OTP_MAX_ATTEMPTS) {
      db.prepare(
        'UPDATE users SET verify_code = NULL, verify_expires_at = NULL, verify_attempts = 0 WHERE id = ?'
      ).run(user.id);
      throw new HttpError(429, 'Too many invalid attempts. Request a new code.', 'CODE_LOCKED');
    }
    db.prepare('UPDATE users SET verify_attempts = ? WHERE id = ?').run(attempts, user.id);
    throw new HttpError(400, 'Invalid verification code', 'INVALID_CODE');
  }
}

async function issueOtpForUser(user, purpose) {
  if (user.verify_expires_at) {
    const issuedAt = Date.parse(user.verify_expires_at) - OTP_TTL_MS;
    if (Date.now() - issuedAt < OTP_COOLDOWN_MS) {
      throw new HttpError(429, 'Please wait 60 seconds before requesting a new code');
    }
  }
  const code = generateOtp();
  const expiresAt = new Date(Date.now() + OTP_TTL_MS).toISOString();
  db.prepare(
    'UPDATE users SET verify_code = ?, verify_expires_at = ?, verify_attempts = 0 WHERE id = ?'
  ).run(code, expiresAt, user.id);
  try {
    await sendVerifyEmail(user.email, code, purpose);
  } catch (err) {
    console.error('Failed to send OTP email:', err);
    throw new HttpError(502, 'Failed to send verification email');
  }
}

function isUniqueConstraintError(err) {
  const msg = String(err && err.message ? err.message : '');
  return msg.includes('UNIQUE constraint failed') || err?.errcode === 2067;
}

const routes = [
  {
    method: 'GET',
    pattern: '/api/v1/health',
    auth: false,
    handler: ({ res }) => sendJson(res, 200, { ok: true }),
  },
  {
    method: 'POST',
    pattern: '/api/v1/auth/register',
    auth: false,
    handler: async ({ body, res }) => {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!email || password.length < 6) {
        throw new HttpError(400, 'Valid email and password (min 6 chars) are required');
      }
      const username =
        typeof body.username === 'string' && body.username.trim() ? body.username.trim() : null;
      const fullName = body.full_name ?? body.fullName ?? null;
      const studentId = body.student_id ?? body.studentId ?? null;
      const targetExam =
        typeof body.target_exam === 'string' && body.target_exam.trim()
          ? body.target_exam.trim()
          : 'TOEIC & IT Vocab';

      const passwordHash = hashPassword(password);
      const code = generateOtp();
      const expiresAt = new Date(Date.now() + OTP_TTL_MS).toISOString();

      try {
        db.prepare(
          `INSERT INTO users (username, email, password_hash, full_name, student_id, target_exam, is_verified, verify_code, verify_expires_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`
        ).run(username, email, passwordHash, fullName, studentId, targetExam, code, expiresAt);
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          throw new HttpError(409, 'Email or username already exists');
        }
        throw err;
      }

      try {
        await sendVerifyEmail(email, code);
      } catch (err) {
        db.prepare('DELETE FROM users WHERE email = ? AND is_verified = 0').run(email);
        console.error('Failed to send verification email:', err);
        throw new HttpError(502, 'Failed to send verification email');
      }

      sendJson(res, 201, { requiresVerification: true, email });
    },
  },
  {
    method: 'POST',
    pattern: '/api/v1/auth/verify-email',
    auth: false,
    handler: ({ body, res }) => {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!email || !code) {
        throw new HttpError(400, 'Email and verification code are required');
      }
      const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (!user) {
        throw new HttpError(400, 'Invalid verification code', 'INVALID_CODE');
      }
      if (user.is_verified) {
        const token = signJwt(user.id, user.token_version || 1);
        sendJson(res, 200, { token, user: sanitizeUser(user) });
        return;
      }
      verifyUserOtp(user, code);
      db.prepare(
        'UPDATE users SET is_verified = 1, verify_code = NULL, verify_expires_at = NULL, verify_attempts = 0 WHERE id = ?'
      ).run(user.id);
      const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
      const token = signJwt(updated.id, updated.token_version || 1);
      sendJson(res, 200, { token, user: sanitizeUser(updated) });
    },
  },
  {
    method: 'POST',
    pattern: '/api/v1/auth/resend-code',
    auth: false,
    handler: async ({ body, res }) => {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!email) {
        throw new HttpError(400, 'Email is required');
      }
      const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (user && !user.is_verified) {
        await issueOtpForUser(user, 'verify');
      }
      sendJson(res, 200, { ok: true });
    },
  },
  {
    method: 'POST',
    pattern: '/api/v1/auth/forgot-password',
    auth: false,
    handler: async ({ body, res }) => {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!email) {
        throw new HttpError(400, 'Email is required');
      }
      const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (user) {
        await issueOtpForUser(user, 'reset');
      }
      sendJson(res, 200, { ok: true });
    },
  },
  {
    method: 'POST',
    pattern: '/api/v1/auth/reset-password',
    auth: false,
    handler: ({ body, res }) => {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
      if (!email || !code || newPassword.length < 6) {
        throw new HttpError(400, 'Email, code, and new password (min 6 chars) are required');
      }
      const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      verifyUserOtp(user, code);
      const passwordHash = hashPassword(newPassword);
      db.prepare(
        'UPDATE users SET password_hash = ?, is_verified = 1, verify_code = NULL, verify_expires_at = NULL, verify_attempts = 0, token_version = COALESCE(token_version, 1) + 1 WHERE id = ?'
      ).run(passwordHash, user.id);
      sendJson(res, 200, { ok: true });
    },
  },
  {
    method: 'POST',
    pattern: '/api/v1/auth/login',
    auth: false,
    handler: ({ body, res }) => {
      const rawIdentifier = body.identifier ?? body.email ?? body.username ?? '';
      const identifier = typeof rawIdentifier === 'string' ? rawIdentifier.trim() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!identifier || !password) {
        throw new HttpError(401, 'Invalid credentials');
      }
      const user = db
        .prepare('SELECT * FROM users WHERE email = ? OR username = ?')
        .get(identifier.toLowerCase(), identifier);
      if (!user || !verifyPassword(password, user.password_hash)) {
        throw new HttpError(401, 'Invalid credentials');
      }
      if (!user.is_verified) {
        throw new HttpError(403, 'Email not verified', 'EMAIL_NOT_VERIFIED');
      }
      const token = signJwt(user.id, user.token_version || 1);
      sendJson(res, 200, { token, user: sanitizeUser(user) });
    },
  },
  {
    method: 'GET',
    pattern: '/api/v1/me',
    auth: true,
    handler: ({ user, res }) => sendJson(res, 200, { user: sanitizeUser(user) }),
  },
  {
    method: 'PUT',
    pattern: '/api/v1/me',
    auth: true,
    handler: ({ user, body, res }) => {
      const updates = [];
      const params = [];

      if (body.username !== undefined) {
        updates.push('username = ?');
        params.push(
          typeof body.username === 'string' && body.username.trim() ? body.username.trim() : null
        );
      }
      if (body.full_name !== undefined || body.fullName !== undefined) {
        updates.push('full_name = ?');
        params.push(body.full_name ?? body.fullName ?? null);
      }
      if (body.student_id !== undefined || body.studentId !== undefined) {
        updates.push('student_id = ?');
        params.push(body.student_id ?? body.studentId ?? null);
      }
      if (body.target_exam !== undefined) {
        updates.push('target_exam = ?');
        params.push(body.target_exam);
      }
      if (body.password !== undefined) {
        if (typeof body.password !== 'string' || body.password.length < 6) {
          throw new HttpError(400, 'Password must be at least 6 characters');
        }
        updates.push('password_hash = ?');
        params.push(hashPassword(body.password));
        updates.push('token_version = COALESCE(token_version, 1) + 1');
      }

      if (updates.length > 0) {
        params.push(user.id);
        try {
          db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params);
        } catch (err) {
          if (isUniqueConstraintError(err)) {
            throw new HttpError(409, 'Username already exists');
          }
          throw err;
        }
      }

      const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
      sendJson(res, 200, { user: sanitizeUser(updated) });
    },
  },
  {
    method: 'GET',
    pattern: '/api/v1/categories',
    auth: false,
    handler: ({ res }) => {
      const rows = db
        .prepare('SELECT category_id, category_name FROM categories ORDER BY category_id ASC')
        .all();
      sendJson(res, 200, rows);
    },
  },
  {
    method: 'GET',
    pattern: '/api/v1/cards',
    auth: true,
    handler: ({ user, query, res }) => {
      const clauses = ['user_id = ?'];
      const params = [user.id];

      const category = query.get('category');
      if (category !== null && category !== '') {
        clauses.push('category_id = ?');
        params.push(Number(category));
      }

      const remembered = query.get('remembered');
      if (remembered === 'true' || remembered === '1') {
        clauses.push('is_remembered = 1');
      } else if (remembered === 'false' || remembered === '0') {
        clauses.push('is_remembered = 0');
      }

      const q = query.get('q');
      if (q !== null && q.trim() !== '') {
        const like = `%${q.trim()}%`;
        clauses.push('(vocab_word LIKE ? OR meaning_th LIKE ? OR example_sentence LIKE ?)');
        params.push(like, like, like);
      }

      const rows = db
        .prepare(`SELECT * FROM flashcards WHERE ${clauses.join(' AND ')} ORDER BY card_id DESC`)
        .all(...params);
      sendJson(res, 200, rows.map(formatCard));
    },
  },
  {
    method: 'POST',
    pattern: '/api/v1/cards',
    auth: true,
    handler: ({ user, body, res }) => {
      const isBatch = Array.isArray(body) || Array.isArray(body?.items);
      const rawItems = Array.isArray(body) ? body : isBatch ? body.items : [body];
      if (rawItems.length === 0) {
        throw new HttpError(400, 'At least one card is required');
      }
      const validated = rawItems.map(validateCardInput);

      const insertStmt = db.prepare(
        `INSERT INTO flashcards (user_id, category_id, vocab_word, part_of_speech, meaning_th, example_sentence, is_remembered)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      const selectStmt = db.prepare('SELECT * FROM flashcards WHERE card_id = ?');

      db.exec('BEGIN');
      try {
        const created = validated.map((item) => {
          const result = insertStmt.run(
            user.id,
            item.category_id,
            item.vocab_word,
            item.part_of_speech,
            item.meaning_th,
            item.example_sentence,
            item.is_remembered
          );
          return formatCard(selectStmt.get(result.lastInsertRowid));
        });
        db.exec('COMMIT');
        sendJson(res, 201, isBatch ? created : created[0]);
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  },
  {
    method: 'PUT',
    pattern: /^\/api\/v1\/cards\/(\d+)$/,
    auth: true,
    handler: ({ user, params, body, res }) => {
      const cardId = Number(params[0]);
      const existing = getOwnedCard(cardId, user.id);

      const next = {
        category_id:
          body.category_id !== undefined
            ? body.category_id != null
              ? Number(body.category_id)
              : null
            : existing.category_id,
        vocab_word:
          body.vocab_word !== undefined ? String(body.vocab_word).trim() : existing.vocab_word,
        part_of_speech:
          body.part_of_speech !== undefined
            ? body.part_of_speech != null
              ? String(body.part_of_speech).trim()
              : null
            : existing.part_of_speech,
        meaning_th:
          body.meaning_th !== undefined ? String(body.meaning_th).trim() : existing.meaning_th,
        example_sentence:
          body.example_sentence !== undefined
            ? body.example_sentence != null
              ? String(body.example_sentence).trim()
              : null
            : existing.example_sentence,
        is_remembered:
          body.is_remembered !== undefined
            ? body.is_remembered
              ? 1
              : 0
            : existing.is_remembered,
      };

      if (!next.vocab_word || !next.meaning_th) {
        throw new HttpError(400, 'vocab_word and meaning_th cannot be empty');
      }

      db.prepare(
        `UPDATE flashcards
         SET category_id = ?, vocab_word = ?, part_of_speech = ?, meaning_th = ?, example_sentence = ?, is_remembered = ?
         WHERE card_id = ?`
      ).run(
        next.category_id,
        next.vocab_word,
        next.part_of_speech,
        next.meaning_th,
        next.example_sentence,
        next.is_remembered,
        cardId
      );

      const updated = db.prepare('SELECT * FROM flashcards WHERE card_id = ?').get(cardId);
      sendJson(res, 200, formatCard(updated));
    },
  },
  {
    method: 'PATCH',
    pattern: /^\/api\/v1\/cards\/(\d+)\/remembered$/,
    auth: true,
    handler: ({ user, params, body, res }) => {
      const cardId = Number(params[0]);
      const existing = getOwnedCard(cardId, user.id);

      let nextValue;
      if (body.is_remembered !== undefined) {
        nextValue = body.is_remembered ? 1 : 0;
      } else if (body.remembered !== undefined) {
        nextValue = body.remembered ? 1 : 0;
      } else {
        nextValue = existing.is_remembered ? 0 : 1;
      }

      db.prepare('UPDATE flashcards SET is_remembered = ? WHERE card_id = ?').run(
        nextValue,
        cardId
      );
      const updated = db.prepare('SELECT * FROM flashcards WHERE card_id = ?').get(cardId);
      sendJson(res, 200, formatCard(updated));
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/v1\/cards\/(\d+)$/,
    auth: true,
    handler: ({ user, params, res }) => {
      const cardId = Number(params[0]);
      getOwnedCard(cardId, user.id);
      db.prepare('DELETE FROM flashcards WHERE card_id = ?').run(cardId);
      res.writeHead(204);
      res.end();
    },
  },
  {
    method: 'GET',
    pattern: '/api/v1/quizzes',
    auth: true,
    handler: ({ user, res }) => {
      const rows = db
        .prepare('SELECT * FROM quizzes WHERE user_id = ? ORDER BY quiz_id DESC')
        .all(user.id);
      sendJson(res, 200, rows);
    },
  },
  {
    method: 'POST',
    pattern: '/api/v1/quizzes',
    auth: true,
    handler: ({ user, body, res }) => {
      const categoryId = body.category_id != null ? Number(body.category_id) : null;
      const score = Number.isFinite(Number(body.score)) ? Number(body.score) : 0;
      const totalQuestions = Number.isFinite(Number(body.total_questions))
        ? Number(body.total_questions)
        : 5;
      const answers = Array.isArray(body.answers) ? body.answers : [];

      db.exec('BEGIN');
      try {
        const result = db
          .prepare(
            `INSERT INTO quizzes (user_id, category_id, score, total_questions)
             VALUES (?, ?, ?, ?)`
          )
          .run(user.id, categoryId, score, totalQuestions);
        const quizId = result.lastInsertRowid;

        if (answers.length > 0) {
          const insertAnswer = db.prepare(
            `INSERT INTO quiz_answers (quiz_id, card_id, selected_choice, is_correct)
             VALUES (?, ?, ?, ?)`
          );
          for (const ans of answers) {
            insertAnswer.run(
              quizId,
              Number(ans.card_id),
              String(ans.selected_choice ?? ''),
              ans.is_correct ? 1 : 0
            );
          }
        }

        const quiz = db.prepare('SELECT * FROM quizzes WHERE quiz_id = ?').get(quizId);
        db.exec('COMMIT');
        sendJson(res, 201, { quiz });
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  },
];

function matchRoute(method, pathname) {
  for (const route of routes) {
    if (route.method !== method) continue;
    if (typeof route.pattern === 'string') {
      if (route.pattern === pathname) return { route, params: [] };
    } else {
      const match = pathname.match(route.pattern);
      if (match) return { route, params: match.slice(1) };
    }
  }
  return null;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  if (pathname === '/' || pathname === '/app') {
    res.writeHead(302, { Location: '/app/' });
    res.end();
    return;
  }
  if (!pathname.startsWith('/app/')) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  let rel = pathname.slice('/app/'.length);
  if (!rel || rel.endsWith('/')) rel += 'index.html';
  let target = path.resolve(PUBLIC_DIR, rel);
  if (!target.startsWith(PUBLIC_DIR + path.sep) && target !== PUBLIC_DIR) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    target = path.join(PUBLIC_DIR, 'index.html');
  }
  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(target).pipe(res);
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');

  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (!url.pathname.startsWith('/api/')) {
      serveStatic(req, res, url.pathname);
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const matched = matchRoute(req.method, url.pathname);
    if (!matched) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    const user = matched.route.auth ? authenticate(req) : null;
    const needsBody = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH';
    const body = needsBody ? await readJsonBody(req) : {};

    await matched.route.handler({
      req,
      res,
      user,
      body,
      params: matched.params,
      query: url.searchParams,
    });
  } catch (err) {
    if (err instanceof HttpError) {
      sendJson(res, err.status, { error: { code: err.code, message: err.message } });
      return;
    }
    console.error(err);
    sendJson(res, 500, { error: 'Internal server error' });
  }
});

server.listen(PORT, () => {
  console.log(`Flash-Card API listening on port ${PORT} (DB: ${DB_PATH})`);
});

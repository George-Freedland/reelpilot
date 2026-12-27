import express from 'express';
import { get, run, now } from './db.js';
import { hashPassword, verifyPassword, randomToken, sha256 } from './crypto.js';
import { HOST, PORT } from './config.js';

const COOKIE = 'rp_session';
const SESSION_DAYS = 30;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const bad = (message) => new HttpError(400, message);
export const notFound = (what = 'Not found') => new HttpError(404, what);

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function setSessionCookie(res, token) {
  const maxAge = token ? SESSION_DAYS * 86400 : 0;
  res.setHeader('Set-Cookie', `${COOKIE}=${token || ''}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`);
}

function startSession(res, userId) {
  const token = randomToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400e3).toISOString();
  run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)', sha256(token), userId, expires);
  setSessionCookie(res, token);
}

const publicUser = (u) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  ai: { enabled: !!u.ai_enabled, model: u.ai_model, keyId: u.ai_key_id ?? null, hasKey: !!u.ai_key_id },
});

/**
 * Guards every /api request:
 *  - the Host header must be this machine (stops DNS-rebinding from other sites),
 *  - anything that changes data must carry a header a cross-site form cannot set,
 *  - the caller must hold a session cookie or a personal API token.
 */
export function guard(req, res, next) {
  const host = String(req.headers.host || '');
  if (![`${HOST}:${PORT}`, `localhost:${PORT}`].includes(host)) {
    return next(new HttpError(403, 'ReelPilot only answers on this machine.'));
  }

  const bearer = /^Bearer (rp_[\w-]+)$/.exec(req.headers.authorization || '');
  if (bearer) {
    const row = get(
      'SELECT u.*, t.id AS token_id FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?',
      sha256(bearer[1]),
    );
    if (!row) return next(new HttpError(401, 'That API token is not valid.'));
    run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', now(), row.token_id);
    req.user = row;
    return next();
  }

  if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-requested-with'] !== 'reelpilot') {
    return next(new HttpError(403, 'Missing X-Requested-With header.'));
  }

  const token = readCookie(req, COOKIE);
  if (token) {
    const row = get(
      'SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?',
      sha256(token),
      now(),
    );
    if (row) req.user = row;
  }
  next();
}

export function requireUser(req, res, next) {
  if (!req.user) return next(new HttpError(401, 'Please sign in.'));
  next();
}

export const authRouter = express.Router();

authRouter.post('/register', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const name = String(req.body.name || '').trim() || email.split('@')[0];
  const password = String(req.body.password || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw bad('Enter a valid email address.');
  if (password.length < 8) throw bad('Use a password of at least 8 characters.');
  if (get('SELECT 1 FROM users WHERE email = ?', email)) throw bad('An account with that email already exists.');
  const { lastInsertRowid } = run(
    'INSERT INTO users (email, name, password_hash) VALUES (?, ?, ?)',
    email, name, hashPassword(password),
  );
  startSession(res, lastInsertRowid);
  res.json({ user: publicUser(get('SELECT * FROM users WHERE id = ?', lastInsertRowid)) });
});

authRouter.post('/login', (req, res) => {
  const user = get('SELECT * FROM users WHERE email = ?', String(req.body.email || '').trim().toLowerCase());
  if (!user || !verifyPassword(String(req.body.password || ''), user.password_hash)) {
    throw new HttpError(401, 'Wrong email or password.');
  }
  startSession(res, user.id);
  res.json({ user: publicUser(user) });
});

authRouter.post('/logout', (req, res) => {
  const token = readCookie(req, COOKIE);
  if (token) run('DELETE FROM sessions WHERE token_hash = ?', sha256(token));
  setSessionCookie(res, null);
  res.json({ ok: true });
});

authRouter.get('/me', (req, res) => {
  res.json({ user: req.user ? publicUser(get('SELECT * FROM users WHERE id = ?', req.user.id)) : null });
});

export { publicUser };

/**
 * Free emergency-email Worker for Panic Support (issue #122).
 *
 * Cloudflare Workers Free + Brevo Free transactional email. This is the
 * only server-side piece: it holds the Brevo API key as a Worker secret
 * (never in the repo, the client bundle, or chat) and sends emergency
 * email to a signed-in user's own saved trusted contacts.
 *
 * Safety contract:
 * - The client sends contact IDs only. Recipient email addresses in the
 *   request body are rejected, so this can never become a spam relay:
 *   addresses are resolved server-side from
 *   users/{uid}/settings/trustedContacts in Firestore, read with the
 *   caller's own Firebase ID token (Firestore rules still apply).
 * - The Firebase ID token is fully verified (RS256 signature against
 *   Google's securetoken JWKS, iss/aud/exp/iat/sub) before anything.
 * - Explicit per-alert user action happens in the app UI; this Worker
 *   only sends when called with a valid token + confirmation payload.
 * - Rate limits + idempotency use the optional RATE_LIMIT_KV binding.
 *   Without KV the Worker still works, but KV setup is REQUIRED for
 *   production abuse protection (see README in this folder).
 * - Nothing about the message, recipients, or location is logged.
 * - "sent" means Brevo accepted the email for delivery; delivery to
 *   the inbox is never claimed. This is not an emergency service.
 */

export const DEFAULT_ALLOWED_ORIGINS = [
  'https://anotherpanicattack.web.app',
  'http://localhost:5173',
];

export const LIMITS = {
  maxContactIds: 10,
  maxContactIdLength: 128,
  maxSubjectLength: 160,
  maxMessageLength: 4000,
  maxSenderNameLength: 80,
  hourlySendsPerUser: 5,
  dailySendsPerUser: 10,
};

const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/* ------------------------------------------------------------------ */
/* Small pure helpers (unit-tested from src/lib)                       */
/* ------------------------------------------------------------------ */

export function allowedOrigins(env = {}) {
  const raw = typeof env.ALLOWED_ORIGINS === 'string' ? env.ALLOWED_ORIGINS : '';
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : [...DEFAULT_ALLOWED_ORIGINS];
}

export function corsHeaders(origin, env = {}) {
  if (!origin || !allowedOrigins(env).includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/**
 * Validate the request body. Returns { ok: true, value } or
 * { ok: false, error }. Recipient addresses are never accepted.
 */
export function validateBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'invalid_body' };
  }
  for (const field of ['to', 'toEmail', 'email', 'recipients', 'cc', 'bcc']) {
    if (field in body) return { ok: false, error: 'recipient_not_allowed' };
  }
  const { contactIds, subject, message, senderName, idempotencyKey } = body;
  if (
    !Array.isArray(contactIds) ||
    contactIds.length === 0 ||
    contactIds.length > LIMITS.maxContactIds ||
    contactIds.some(
      (id) =>
        typeof id !== 'string' ||
        id.trim() === '' ||
        id.length > LIMITS.maxContactIdLength,
    )
  ) {
    return { ok: false, error: 'invalid_contact_ids' };
  }
  if (
    typeof subject !== 'string' ||
    subject.trim() === '' ||
    subject.length > LIMITS.maxSubjectLength
  ) {
    return { ok: false, error: 'invalid_subject' };
  }
  if (
    typeof message !== 'string' ||
    message.trim() === '' ||
    message.length > LIMITS.maxMessageLength
  ) {
    return { ok: false, error: 'invalid_message' };
  }
  if (
    senderName !== undefined &&
    (typeof senderName !== 'string' ||
      senderName.length > LIMITS.maxSenderNameLength)
  ) {
    return { ok: false, error: 'invalid_sender_name' };
  }
  if (
    typeof idempotencyKey !== 'string' ||
    idempotencyKey.length < 8 ||
    idempotencyKey.length > 128
  ) {
    return { ok: false, error: 'invalid_idempotency_key' };
  }
  return {
    ok: true,
    value: {
      contactIds: [...new Set(contactIds.map((id) => id.trim()))],
      subject: subject.trim(),
      message,
      senderName: senderName?.trim() || undefined,
      idempotencyKey,
    },
  };
}

/** Parse a Firestore REST document into trusted contacts. */
export function parseTrustedContactsDoc(doc) {
  const values =
    doc?.fields?.contacts?.arrayValue?.values ??
    doc?.fields?.contacts?.arrayValue?.value ??
    [];
  if (!Array.isArray(values)) return [];
  const contacts = [];
  for (const entry of values) {
    const fields = entry?.mapValue?.fields ?? {};
    const str = (name) =>
      typeof fields[name]?.stringValue === 'string'
        ? fields[name].stringValue
        : undefined;
    const id = str('id');
    if (!id) continue;
    contacts.push({ id, name: str('name'), email: str('email') });
  }
  return contacts;
}

/**
 * Resolve requested contact IDs against the user's saved contacts.
 * Unknown IDs and contacts without a valid email are rejected
 * per-contact; they are never sent to.
 */
export function resolveRecipients(contactIds, savedContacts) {
  const byId = new Map(savedContacts.map((c) => [c.id, c]));
  return contactIds.map((contactId) => {
    const contact = byId.get(contactId);
    if (!contact) return { contactId, ok: false, error: 'unknown_contact' };
    const email = contact.email?.trim() ?? '';
    if (!EMAIL_RE.test(email)) {
      return { contactId, ok: false, error: 'no_valid_email' };
    }
    return { contactId, ok: true, email, name: contact.name?.trim() || undefined };
  });
}

export function rateLimitKeys(uid, now = new Date()) {
  const iso = now.toISOString();
  return {
    hourly: `rl:${uid}:h:${iso.slice(0, 13)}`,
    daily: `rl:${uid}:d:${iso.slice(0, 10)}`,
  };
}

/**
 * KV-backed per-user rate limit + idempotency. `kv` is a Workers KV
 * namespace (get/put). Returns { allowed, duplicateResults? }.
 * KV is eventually consistent, so this is abuse damping, not a hard
 * quota; Brevo's own free-tier cap (300/day) is the backstop.
 */
export async function checkRateLimitAndIdempotency(kv, uid, idempotencyKey, now = new Date()) {
  if (!kv) return { allowed: true, kvBound: false };
  const idemKey = `idem:${uid}:${idempotencyKey}`;
  const previous = await kv.get(idemKey);
  if (previous) {
    try {
      return { allowed: true, kvBound: true, duplicateResults: JSON.parse(previous) };
    } catch {
      return { allowed: true, kvBound: true, duplicateResults: [] };
    }
  }
  const keys = rateLimitKeys(uid, now);
  const [hourlyRaw, dailyRaw] = await Promise.all([
    kv.get(keys.hourly),
    kv.get(keys.daily),
  ]);
  const hourly = Number.parseInt(hourlyRaw ?? '0', 10) || 0;
  const daily = Number.parseInt(dailyRaw ?? '0', 10) || 0;
  if (hourly >= LIMITS.hourlySendsPerUser || daily >= LIMITS.dailySendsPerUser) {
    return { allowed: false, kvBound: true, error: 'rate_limited' };
  }
  await Promise.all([
    kv.put(keys.hourly, String(hourly + 1), { expirationTtl: 3600 }),
    kv.put(keys.daily, String(daily + 1), { expirationTtl: 86400 }),
  ]);
  return { allowed: true, kvBound: true, idemKey };
}

export async function recordIdempotency(kv, idemKey, results) {
  if (!kv || !idemKey) return;
  await kv.put(idemKey, JSON.stringify(results), { expirationTtl: 86400 });
}

/* ------------------------------------------------------------------ */
/* Firebase ID-token verification (RS256 via Google JWKS)              */
/* ------------------------------------------------------------------ */

function base64UrlToBytes(segment) {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJsonSegment(segment) {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(segment)));
}

let jwksCache = { keys: null, fetchedAt: 0 };

export async function verifyFirebaseIdToken(
  token,
  projectId,
  { fetchFn = fetch, nowSeconds = Math.floor(Date.now() / 1000) } = {},
) {
  if (typeof token !== 'string' || !projectId) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header;
  let payload;
  try {
    header = decodeJsonSegment(parts[0]);
    payload = decodeJsonSegment(parts[1]);
  } catch {
    return null;
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) return null;
  if (payload.aud !== projectId) return null;
  if (typeof payload.sub !== 'string' || payload.sub === '') return null;
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) return null;
  if (typeof payload.iat !== 'number' || payload.iat > nowSeconds + 300) return null;
  if (
    typeof payload.auth_time !== 'number' ||
    payload.auth_time > nowSeconds + 300
  ) {
    return null;
  }

  if (!jwksCache.keys || Date.now() - jwksCache.fetchedAt > 3600_000) {
    const res = await fetchFn(JWKS_URL);
    if (!res.ok) return null;
    const jwks = await res.json();
    jwksCache = { keys: jwks.keys ?? [], fetchedAt: Date.now() };
  }
  const jwk = jwksCache.keys.find((k) => k.kid === header.kid);
  if (!jwk) return null;
  let key;
  try {
    key = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
  } catch {
    return null;
  }
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    base64UrlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!valid) return null;
  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    emailVerified: payload.email_verified === true,
  };
}

/* ------------------------------------------------------------------ */
/* Firestore + Brevo                                                   */
/* ------------------------------------------------------------------ */

export async function loadSavedContacts(projectId, uid, idToken, fetchFn = fetch) {
  const url =
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
    `/databases/(default)/documents/users/${encodeURIComponent(uid)}` +
    `/settings/trustedContacts`;
  const res = await fetchFn(url, {
    headers: { Authorization: `Bearer ${idToken}` },
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`firestore_${res.status}`);
  return parseTrustedContactsDoc(await res.json());
}

export async function sendViaBrevo(env, { recipient, subject, message, senderName, replyToEmail }, fetchFn = fetch) {
  const text = senderName
    ? `${message}\n\n— ${senderName} (via Panic Support)`
    : message;
  const payload = {
    sender: {
      email: env.BREVO_SENDER_EMAIL,
      name: env.BREVO_SENDER_NAME || 'Panic Support',
    },
    to: [
      recipient.name
        ? { email: recipient.email, name: recipient.name }
        : { email: recipient.email },
    ],
    subject,
    textContent: text,
    tags: ['panic-support-emergency'],
  };
  if (replyToEmail && EMAIL_RE.test(replyToEmail)) {
    payload.replyTo = { email: replyToEmail };
  }
  const res = await fetchFn(BREVO_SEND_URL, {
    method: 'POST',
    headers: {
      'api-key': env.BREVO_API_KEY,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (res.ok) return { status: 'sent', provider: 'brevo' };
  return {
    status: 'failed',
    provider: 'brevo',
    error: `brevo_http_${res.status}`,
  };
}

/* ------------------------------------------------------------------ */
/* Worker entry                                                        */
/* ------------------------------------------------------------------ */

function jsonResponse(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(cors ?? {}) },
  });
}

export async function handleRequest(request, env = {}, deps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const origin = request.headers.get('Origin');
  const cors = corsHeaders(origin, env);

  if (request.method === 'OPTIONS') {
    if (!cors) return new Response(null, { status: 403 });
    return new Response(null, { status: 204, headers: cors });
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, cors);
  }
  if (origin && !cors) {
    return jsonResponse({ error: 'origin_not_allowed' }, 403, null);
  }

  const projectId = env.FIREBASE_PROJECT_ID || 'anotherpanicattack';
  const authHeader = request.headers.get('Authorization') ?? '';
  const idToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice('Bearer '.length).trim()
    : '';
  const caller = idToken
    ? await verifyFirebaseIdToken(idToken, projectId, { fetchFn })
    : null;
  if (!caller) return jsonResponse({ error: 'unauthenticated' }, 401, cors);

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'invalid_json' }, 400, cors);
  }
  const validated = validateBody(body);
  if (!validated.ok) return jsonResponse({ error: validated.error }, 400, cors);
  const { contactIds, subject, message, senderName, idempotencyKey } =
    validated.value;

  if (!env.BREVO_API_KEY || !env.BREVO_SENDER_EMAIL) {
    return jsonResponse(
      {
        error: 'email_not_configured',
        results: contactIds.map((contactId) => ({
          contactId,
          status: 'failed',
          provider: 'brevo',
          error: 'email_not_configured',
        })),
      },
      503,
      cors,
    );
  }

  const kv = env.RATE_LIMIT_KV ?? null;
  const gate = await checkRateLimitAndIdempotency(
    kv,
    caller.uid,
    idempotencyKey,
  );
  if (gate.duplicateResults) {
    return jsonResponse(
      { results: gate.duplicateResults, duplicate: true },
      200,
      cors,
    );
  }
  if (!gate.allowed) {
    return jsonResponse(
      {
        error: 'rate_limited',
        results: contactIds.map((contactId) => ({
          contactId,
          status: 'failed',
          provider: 'brevo',
          error: 'rate_limited',
        })),
      },
      429,
      cors,
    );
  }

  let savedContacts;
  try {
    savedContacts = await loadSavedContacts(
      projectId,
      caller.uid,
      idToken,
      fetchFn,
    );
  } catch {
    return jsonResponse({ error: 'contacts_unavailable' }, 502, cors);
  }

  const recipients = resolveRecipients(contactIds, savedContacts);
  const results = [];
  for (const recipient of recipients) {
    if (!recipient.ok) {
      results.push({
        contactId: recipient.contactId,
        status: 'failed',
        provider: 'brevo',
        error: recipient.error,
      });
      continue;
    }
    try {
      const sent = await sendViaBrevo(
        env,
        {
          recipient,
          subject,
          message,
          senderName,
          replyToEmail: caller.emailVerified ? caller.email : undefined,
        },
        fetchFn,
      );
      results.push({ contactId: recipient.contactId, ...sent });
    } catch {
      results.push({
        contactId: recipient.contactId,
        status: 'failed',
        provider: 'brevo',
        error: 'brevo_unreachable',
      });
    }
  }

  await recordIdempotency(kv, gate.idemKey, results);
  return jsonResponse({ results }, 200, cors);
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};

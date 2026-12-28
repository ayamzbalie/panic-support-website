import { describe, expect, it } from 'vitest';
// Plain-JS Cloudflare Worker helpers (worker/emergency-email). The
// Worker itself runs on Cloudflare, not in this bundle; these tests
// pin its safety contract in CI without new dependencies.
import {
  checkRateLimitAndIdempotency,
  corsHeaders,
  parseTrustedContactsDoc,
  resolveRecipients,
  validateBody,
} from '../../worker/emergency-email/src/index.js';

const validBody = {
  contactIds: ['c1'],
  subject: 'I need support right now',
  message: 'Please call me.',
  idempotencyKey: 'test-key-123',
};

describe('emergency-email Worker validateBody', () => {
  it('accepts contact IDs only and dedupes them', () => {
    const result = validateBody({ ...validBody, contactIds: ['c1', 'c1'] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.contactIds).toEqual(['c1']);
  });

  it('rejects recipient addresses from the client (no spam relay)', () => {
    for (const field of ['to', 'toEmail', 'email', 'recipients']) {
      expect(validateBody({ ...validBody, [field]: 'x@example.com' })).toEqual({
        ok: false,
        error: 'recipient_not_allowed',
      });
    }
  });

  it('caps recipients, subject, and message', () => {
    expect(
      validateBody({
        ...validBody,
        contactIds: Array.from({ length: 11 }, (_, i) => `c${i}`),
      }).ok,
    ).toBe(false);
    expect(validateBody({ ...validBody, subject: 'x'.repeat(161) }).ok).toBe(
      false,
    );
    expect(validateBody({ ...validBody, message: 'x'.repeat(4001) }).ok).toBe(
      false,
    );
    expect(validateBody({ ...validBody, idempotencyKey: 'short' }).ok).toBe(
      false,
    );
  });
});

describe('emergency-email Worker recipient resolution', () => {
  it('parses the Firestore trustedContacts document shape', () => {
    const doc = {
      fields: {
        contacts: {
          arrayValue: {
            values: [
              {
                mapValue: {
                  fields: {
                    id: { stringValue: 'c1' },
                    name: { stringValue: 'Amma' },
                    email: { stringValue: 'amma@example.com' },
                  },
                },
              },
            ],
          },
        },
      },
    };
    expect(parseTrustedContactsDoc(doc)).toEqual([
      { id: 'c1', name: 'Amma', email: 'amma@example.com' },
    ]);
    expect(parseTrustedContactsDoc({})).toEqual([]);
  });

  it('rejects unknown IDs and contacts without a valid email', () => {
    const saved = [
      { id: 'c1', name: 'Amma', email: 'amma@example.com' },
      { id: 'c2', name: 'NoEmail' },
    ];
    expect(resolveRecipients(['c1', 'c2', 'nope'], saved)).toEqual([
      { contactId: 'c1', ok: true, email: 'amma@example.com', name: 'Amma' },
      { contactId: 'c2', ok: false, error: 'no_valid_email' },
      { contactId: 'nope', ok: false, error: 'unknown_contact' },
    ]);
  });
});

describe('emergency-email Worker CORS + rate limit', () => {
  it('allows only the app and local dev origins by default', () => {
    expect(
      corsHeaders('https://anotherpanicattack.web.app')?.[
        'Access-Control-Allow-Origin'
      ],
    ).toBe('https://anotherpanicattack.web.app');
    expect(corsHeaders('http://localhost:5173')).not.toBeNull();
    expect(corsHeaders('https://evil.example.com')).toBeNull();
    expect(corsHeaders(null)).toBeNull();
  });

  it('enforces hourly cap and returns stored results for a duplicate key', async () => {
    const store = new Map<string, string>();
    const kv = {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string) => {
        store.set(key, value);
      },
    };
    const now = new Date('2026-12-28T12:00:00Z');
    for (let i = 0; i < 5; i += 1) {
      const gate = await checkRateLimitAndIdempotency(kv, 'uid1', `key-${i}-abcd`, now);
      expect(gate.allowed).toBe(true);
    }
    const blocked = await checkRateLimitAndIdempotency(kv, 'uid1', 'key-6-abcd', now);
    expect(blocked).toMatchObject({ allowed: false, error: 'rate_limited' });

    store.set('idem:uid1:dup-key-123', JSON.stringify([{ contactId: 'c1', status: 'sent' }]));
    const duplicate = await checkRateLimitAndIdempotency(kv, 'uid1', 'dup-key-123', now);
    expect(duplicate.duplicateResults).toEqual([
      { contactId: 'c1', status: 'sent' },
    ]);

    // Unbound KV still allows sending (documented production gap).
    expect(
      (await checkRateLimitAndIdempotency(null, 'uid1', 'key-x-abcd', now))
        .allowed,
    ).toBe(true);
  });
});

/** Types for the plain-JS Worker helpers, used by unit tests in src/lib. */
export const DEFAULT_ALLOWED_ORIGINS: string[];
export const LIMITS: {
  maxContactIds: number;
  maxContactIdLength: number;
  maxSubjectLength: number;
  maxMessageLength: number;
  maxSenderNameLength: number;
  hourlySendsPerUser: number;
  dailySendsPerUser: number;
};
export function allowedOrigins(env?: Record<string, unknown>): string[];
export function corsHeaders(
  origin: string | null,
  env?: Record<string, unknown>,
): Record<string, string> | null;
export function validateBody(
  body: unknown,
):
  | {
      ok: true;
      value: {
        contactIds: string[];
        subject: string;
        message: string;
        senderName?: string;
        idempotencyKey: string;
      };
    }
  | { ok: false; error: string };
export function parseTrustedContactsDoc(
  doc: unknown,
): Array<{ id: string; name?: string; email?: string }>;
export function resolveRecipients(
  contactIds: string[],
  savedContacts: Array<{ id: string; name?: string; email?: string }>,
): Array<
  | { contactId: string; ok: true; email: string; name?: string }
  | { contactId: string; ok: false; error: string }
>;
export function rateLimitKeys(
  uid: string,
  now?: Date,
): { hourly: string; daily: string };
export function checkRateLimitAndIdempotency(
  kv: {
    get(key: string): Promise<string | null>;
    put(
      key: string,
      value: string,
      opts?: { expirationTtl?: number },
    ): Promise<void>;
  } | null,
  uid: string,
  idempotencyKey: string,
  now?: Date,
): Promise<{
  allowed: boolean;
  kvBound: boolean;
  error?: string;
  idemKey?: string;
  duplicateResults?: unknown[];
}>;

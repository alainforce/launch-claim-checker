// The user a check runs for. Rule 7 (run as the user) means results contain evidence that user may
// read and others may not, so every stored run is keyed by its user. That account id must come from
// the Forge invocation context (resolver), never from the frontend payload, or one user could read
// another user's results by sending their id.
//
// ContextAccountId is a branded string: the only way to make one is accountIdFromContext(), so storage
// key builders that require it cannot be fed a raw payload string (checked by the type checker).

declare const brand: unique symbol;
export type ContextAccountId = string & { readonly [brand]: 'ContextAccountId' };

const ACCOUNT_ID = /^[A-Za-z0-9:_-]{6,128}$/;

export class AccountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountError';
  }
}

/**
 * The signed-in user of an invocation. Throws when there is none (or it looks malformed). Two shapes, both
 * set by the platform (never by a payload):
 * - UI resolvers: `context.accountId`;
 * - plain functions such as Rovo actions: `context.principal.accountId` (Forge "Function Arguments").
 * If both are present they must agree.
 */
export function accountIdFromContext(context: unknown): ContextAccountId {
  const c = context as { accountId?: unknown; principal?: { accountId?: unknown } | null } | null | undefined;
  const direct = c?.accountId;
  const principal = c?.principal?.accountId;
  if (direct !== undefined && principal !== undefined && direct !== principal) throw new AccountError('The invocation context names two different users.');
  const id = direct ?? principal;
  if (typeof id !== 'string' || !ACCOUNT_ID.test(id)) throw new AccountError('No signed-in user in the invocation context.');
  return id as ContextAccountId;
}

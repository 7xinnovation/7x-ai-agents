/**
 * Requests the server makes to ITSELF in-process: the A2A task engine calls the
 * chat handler as a function, with a request object it built.
 *
 * They never crossed the network. They were authenticated at their own doorway,
 * the conversation ids they carry come out of our own task store, and they have
 * no forwarded client address. So the two checks the chat route applies to a
 * visitor do not apply to them: they are not asked for a conversation token
 * (lib/conversationToken) and are not metered under one shared "unknown"
 * address (lib/rateLimit).
 *
 * Membership is by object identity. No header, cookie or body an outside caller
 * sends can put a request in here.
 */
const internal = new WeakSet<Request>();
export const markInternalRequest = <T extends Request>(req: T): T => (internal.add(req), req);
export const isInternalRequest = (req: Request): boolean => internal.has(req);

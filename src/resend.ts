// Messages a dropped link may have lost: which one is pending, whether the
// host still asks for it, and the ones this link has already sent again.

/** A message the host has not answered. */
export interface PendingMessage {
  text: string;
  /** The policy's kind: one pending message per kind. */
  kind: string;
  /** The context frame the app had when it sent the message: the decision
   *  it answers. */
  context: string;
  /** Already sent again on a later link: never a third time. */
  resent: boolean;
}

/** Pending messages by kind, in the order sent. Keep one store per logical
 *  session (for instance per resume token) and hand the same store to every
 *  client that resumes it. */
export type ResendStore = Map<string, PendingMessage>;

export function newResendStore(): ResendStore {
  return new Map();
}

/**
 * Which messages may be sent again after a link is rebuilt, and when.
 *
 * The guarantee is at-most-once retransmission, not exactly-once effects:
 * the client sends a tracked message again at most once, and only when the
 * host's answer to the resume (its latest context frame) says the message
 * is still owed. Whether that is true is the policy's judgment of a
 * snapshot; a host that applies messages asynchronously, or answers before
 * it has applied what it received, can show a message as owed that it is
 * about to apply. For any action that must not apply twice, give each
 * message an application request id and have the host drop ids it has
 * already applied; for an idempotent one (a move for a numbered turn, say)
 * the snapshot is enough.
 *
 * - `kindOf` names a tracked message's kind (or null: never resent); one
 *   message per kind is pending at a time, the latest;
 * - `isContext` picks the host frames that show what the app is being asked
 *   (a state snapshot, say): the latest one is what an outgoing message
 *   answers;
 * - `tracks` says whether a context frame names the decision a message
 *   answers (default: always);
 * - `stillOwed` says whether a context frame still asks for the pending
 *   message, so sending it again applies it once. It gets the latest
 *   context frame that came with the host's answer to the resume, or null
 *   when there was none (the host answered with an error, say);
 * - `isAnswer` picks the host frames that settle pending messages (default:
 *   isContext);
 * - `idOf` names a message's identity (its request id). When given, a
 *   message the app sends with the id of one the client has just sent again
 *   (the app's own retry) is not sent a second time, until the host's
 *   answer settles it. Without it nothing the app sends is dropped, so two
 *   identical texts are two messages.
 */
export interface ResendPolicy {
  kindOf(text: string): string | null;
  isContext(text: string): boolean;
  tracks?(context: string, text: string, kind: string): boolean;
  stillOwed(context: string | null, pending: PendingMessage): boolean;
  isAnswer?(text: string): boolean;
  idOf?(text: string): string | null;
}

/** The policy of a client that never sends anything again. */
const NEVER: ResendPolicy = {
  kindOf: () => null,
  isContext: () => false,
  stillOwed: () => false,
};

/** One client's use of its session's store. */
export class Resender {
  private readonly policy: ResendPolicy;
  private readonly store: ResendStore;
  /** The ids (ResendPolicy.idOf) of the messages this link sent again after
   *  its resume: the app's own retry of one is not sent a second time. */
  private readonly resentIds = new Set<string | null>();
  /** The latest context frame handed to the app. */
  private seen: string | null = null;

  constructor(opts: { policy: ResendPolicy; store: ResendStore } = { policy: NEVER, store: newResendStore() }) {
    this.policy = opts.policy;
    this.store = opts.store;
  }

  private idOf(pending: PendingMessage): string | null {
    return this.policy.idOf?.(pending.text) ?? null;
  }

  /** Notes a host frame as the context the app's next message answers. */
  see(text: string): void {
    if (this.policy.isContext(text)) this.seen = text;
  }

  /** A tracked message going out is pending until the host answers it,
   *  kept with the context it answers. One sent with no context that names
   *  its decision is not kept, so it is never sent again. */
  track(text: string): void {
    const kind = this.policy.kindOf(text);
    if (kind === null) return;
    // re-inserted, so the kinds stay in the order sent
    this.store.delete(kind);
    if (this.seen === null || this.policy.tracks?.(this.seen, text, kind) === false) return;
    this.store.set(kind, { text, kind, context: this.seen, resent: false });
  }

  /** A frame from the host settles each pending message it no longer shows
   *  owed. */
  settle(text: string): void {
    const context = this.policy.isContext(text) ? text : null;
    const isAnswer = this.policy.isAnswer?.(text) ?? context !== null;
    if (!isAnswer) return;
    for (const [kind, pending] of this.store) {
      if (!this.policy.stillOwed(context, pending)) this.store.delete(kind);
    }
    // a message sent again is settled: the same id later is a new message
    const owed = new Set([...this.store.values()].map((pending) => this.idOf(pending)));
    for (const id of this.resentIds) if (!owed.has(id)) this.resentIds.delete(id);
  }

  /** On a resume, the pending messages to send once more, given the frames
   *  that came with the host's answer; the others are settled. */
  *owedAfter(early: readonly string[]): Generator<PendingMessage> {
    for (const text of early) this.see(text);
    for (const [kind, pending] of [...this.store]) {
      if (!pending.resent && this.policy.stillOwed(this.seen, pending)) yield pending;
      else this.store.delete(kind);
    }
  }

  sentAgain(pending: PendingMessage): void {
    pending.resent = true;
    const id = this.idOf(pending);
    if (id !== null) this.resentIds.add(id);
  }

  /** Whether `text` is the app's own retry of a message just sent again. */
  isRetry(text: string): boolean {
    return this.resentIds.size > 0 && this.resentIds.has(this.policy.idOf?.(text) ?? null);
  }
}

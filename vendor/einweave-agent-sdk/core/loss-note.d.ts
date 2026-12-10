import type { ChangePayload } from "./wire";
/**
 * Whether this change is one the model is told of: a `channel` delete WITH a reason, not `left` (the agent's own
 * leave), and not done by the agent itself.
 */
export declare function tellsLoss(c: ChangePayload, agentId: string | undefined): boolean;
export interface LossNoteContext {
    /** This agent's id now (its own act is not told). */
    agentId: string | undefined;
    /** The channel's name as the host knew it: used only when the frame carries no `hint.name` (the server's, read before the write). */
    name?: string;
    /** Whether the SERVER still lets the agent read the channel now (a public channel). Unknown: the note says nothing about reading. */
    readable?: boolean;
    /** How this host's model still reads a public channel it was removed from, e.g. "read_messages". */
    readWith: string;
}
/**
 * The note for a change `tellsLoss` accepts, else null. One line, no label: the host puts its own in front. Names are
 * the server's, stripped of control characters, a newline read as a space (no name starts a line of its own).
 */
export declare function lossNote(c: ChangePayload, ctx: LossNoteContext): string | null;

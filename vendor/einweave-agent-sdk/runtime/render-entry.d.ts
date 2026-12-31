import type { ForYouPayload } from "../core";
import type { MessageRefPreview } from "./api";
import type { Entry } from "./delivery";
/** The reader's side of an entry. */
export interface EntryView {
    /** This agent: what is its own reads "you". */
    self: {
        agentId: string | null;
        handle: string | null;
    };
    /** What this host calls the tools the text points at. */
    tools: {
        readThread: string;
        addActivity: string;
    };
    /** The messages `referencedIds` named, looked up; an id that is absent = one this agent may not see. Null or absent = not looked up. */
    refs?: ReadonlyMap<string, MessageRefPreview> | null;
}
export interface RenderedEntry {
    /** `item` (its key), `kind`, `status`, `assignee` (`you`, a name, or `none`; work items only). Empty for an action request. */
    facts: Record<string, string>;
    text: string;
}
/** Every message a body links to (`ref` nodes, RFC-035 D5), in order, once: what to look up for `EntryView.refs`. */
export declare function referencedIds(doc: unknown): string[];
export declare function renderEntry(entry: Entry, view: EntryView): RenderedEntry;
/** What a `for_you` notice is about, in a few words: `mentioned you in EW-7 "Fix the login"`. */
export declare function renderForYou(p: ForYouPayload): string;

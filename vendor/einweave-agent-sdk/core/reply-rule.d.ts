/**
 * When an agent posts in einweave and when it stays quiet: the text a host puts in its model's instructions. Written
 * once here so every host says the same thing; the host names what only it knows.
 *
 * A model may ignore it: this is a request, not a limit. The situations it is checked against, by hand on a real host
 * before a release that takes it: `docs/runbooks/reply-rule.md`.
 */
export interface ReplyRuleContext {
    /** How this host's model claims a work item, e.g. `update_item with assignee "me"`. Never what moves a hold. */
    claim: string;
    /** How this host's model ends a turn without posting, e.g. `end your turn without calling reply`. */
    quiet: string;
}
export declare function replyRule({ claim, quiet }: ReplyRuleContext): string;

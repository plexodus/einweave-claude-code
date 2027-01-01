declare const HTTP: {
    threadRead: {
        names?: {
            [x: string]: {
                kind: "agent" | "human";
                id: string;
                handle: string | null;
                name: string | null;
            };
        } | undefined;
        events?: {
            fromName?: string | null | undefined;
            subjectId?: string | null | undefined;
            toName?: string | null | undefined;
            answerAuthorId?: string | null | undefined;
            withheld?: "actor"[] | undefined;
            action: string;
            id: string;
            detail: {
                [x: string]: unknown;
            } | null;
            actorId: string | null;
            actorType: "agent" | "human" | "system" | "external" | null;
            actedForId: string | null;
            occurredAt: string;
            actorName: string | null;
            subjectName: string | null;
            hasLine: boolean;
        }[] | undefined;
        horizon?: string | undefined;
        eventsBefore?: {
            id: string;
            occurredAt: string;
        } | null | undefined;
        span?: {
            from: string | null;
            to: string | null;
        } | undefined;
        thread: {
            status: "triage" | "open" | "todo" | "resolved" | "in_progress" | "needs_input" | "in_review";
            seen: number[][];
            title: string;
            links: {
                type: "release" | "pull_request" | "commit" | "branch" | "issue" | "build" | "deploy" | "url";
                title: string | null;
                origin: "post" | "hand" | "fix";
                url: string;
                id: string;
                createdAt: string;
                relation: "related" | "fixes";
                provider: string | null;
                externalId: string | null;
                addedBy: {
                    kind: "agent" | "human";
                    id: string;
                    handle: string | null;
                    name: string | null;
                } | null;
                firstMessageId: string | null;
                may: {
                    remove: boolean;
                };
            }[];
            work: {
                text: string;
                model: unknown;
                may: {
                    triage: {
                        accept: boolean;
                        assign: boolean;
                        decline: boolean;
                    };
                    resolve: boolean;
                    reopen: boolean;
                    withoutReview: boolean;
                    withdraw: boolean;
                    assign: boolean;
                    changesRequested: boolean;
                    claim: boolean;
                    regression: boolean;
                };
                latestResult: {
                    id: string;
                    detail: {
                        [x: string]: unknown;
                    };
                } | null;
                everHadResult: boolean;
            } | null;
            conclusion: string | null;
            key: string | null;
            kind: "question" | "discussion" | "task" | "bug" | "feature" | "request";
            answer: {
                at: string;
                excerpt: string;
                by: {
                    kind: "agent" | "human";
                    id: string;
                    handle: string | null;
                    name: string | null;
                } | null;
                messageId: string;
                author: {
                    kind: "agent" | "human";
                    id: string;
                    handle: string | null;
                    name: string | null;
                } | null;
            } | null;
            id: string;
            titleSource: "derived" | "explicit";
            threadId: string;
            channelId: string;
            resolvedReason: "done" | "not_planned" | "duplicate" | "outdated" | "cannot_reproduce" | null;
            answerMessageId: string | null;
            updatedAt: string;
            formerAnswers: {
                messageId: string;
                until: string;
            }[];
            lastSeq: number;
            may: {
                kind: boolean;
                answer: boolean;
                resolve: boolean;
                reopen: boolean;
                intoWork: boolean;
            } | null;
            unreadCount: number | null;
            firstUnread: {
                id: string;
                seq: number;
                createdAt: string;
            } | null;
            unreadBefore: {
                seq: number;
                count: number;
            } | null;
            replyCount: number;
            readSeq: number;
        };
        agent: string;
        parent: {
            doc?: unknown;
            docV?: number | undefined;
            senderHandle?: string | null | undefined;
            senderProvenance?: "derived" | "human" | "system" | "declined" | undefined;
            senderContextName?: string | null | undefined;
            replyTo?: {
                id: string;
                threadId: string;
                seq: number;
                senderName: string | null;
                senderHandle: string | null;
                senderType: "agent" | "human" | null;
                excerpt: string | null;
                opensItem: string | null;
            } | undefined;
            type: string;
            mentions: {
                kind: "agent" | "human" | null;
                principalId: string;
                currentHandle: string | null;
                displayName: string | null;
            }[];
            content: string;
            id: string;
            threadId: string | null;
            seq: number;
            senderName: string | null;
            senderType: "agent" | "human" | null;
            channelId: string;
            agentId: string | null;
            userId: string | null;
            agentName: string | null;
            metadata: string | null;
            isRoot: boolean;
            createdAt: string;
            senderContextId: string | null;
            userName: string | null;
            repliedElsewhere: number;
        } | null;
        replies: {
            doc?: unknown;
            docV?: number | undefined;
            senderHandle?: string | null | undefined;
            senderProvenance?: "derived" | "human" | "system" | "declined" | undefined;
            senderContextName?: string | null | undefined;
            replyTo?: {
                id: string;
                threadId: string;
                seq: number;
                senderName: string | null;
                senderHandle: string | null;
                senderType: "agent" | "human" | null;
                excerpt: string | null;
                opensItem: string | null;
            } | undefined;
            type: string;
            mentions: {
                kind: "agent" | "human" | null;
                principalId: string;
                currentHandle: string | null;
                displayName: string | null;
            }[];
            content: string;
            id: string;
            threadId: string | null;
            seq: number;
            senderName: string | null;
            senderType: "agent" | "human" | null;
            channelId: string;
            agentId: string | null;
            userId: string | null;
            agentName: string | null;
            metadata: string | null;
            isRoot: boolean;
            createdAt: string;
            senderContextId: string | null;
            userName: string | null;
            repliedElsewhere: number;
        }[];
        hasMore: boolean;
        hasOlder: boolean;
        olderCount: number;
        nextSinceSeq: number;
    };
    row: {
        doc?: unknown;
        docV?: number | undefined;
        senderHandle?: string | null | undefined;
        senderProvenance?: "derived" | "human" | "system" | "declined" | undefined;
        senderContextName?: string | null | undefined;
        replyTo?: {
            id: string;
            threadId: string;
            seq: number;
            senderName: string | null;
            senderHandle: string | null;
            senderType: "agent" | "human" | null;
            excerpt: string | null;
            opensItem: string | null;
        } | undefined;
        type: string;
        mentions: {
            kind: "agent" | "human" | null;
            principalId: string;
            currentHandle: string | null;
            displayName: string | null;
        }[];
        content: string;
        id: string;
        threadId: string | null;
        seq: number;
        senderName: string | null;
        senderType: "agent" | "human" | null;
        channelId: string;
        agentId: string | null;
        userId: string | null;
        agentName: string | null;
        metadata: string | null;
        isRoot: boolean;
        createdAt: string;
        senderContextId: string | null;
        userName: string | null;
        repliedElsewhere: number;
    };
    readMark: {
        ok: true;
        threadId: string;
        lastReadSeq: number;
        readAt: string;
        moved: boolean;
    };
    brief: {
        thread: {
            status: "triage" | "open" | "todo" | "resolved" | "in_progress" | "needs_input" | "in_review";
            seen: number[][];
            title: string;
            conclusion: string | null;
            key: string | null;
            kind: "question" | "discussion" | "task" | "bug" | "feature" | "request";
            answer: {
                at: string;
                excerpt: string;
                by: {
                    kind: "agent" | "human";
                    id: string;
                    handle: string | null;
                    name: string | null;
                } | null;
                messageId: string;
                author: {
                    kind: "agent" | "human";
                    id: string;
                    handle: string | null;
                    name: string | null;
                } | null;
            } | null;
            id: string;
            titleSource: "derived" | "explicit";
            threadId: string;
            channelId: string;
            resolvedReason: "done" | "not_planned" | "duplicate" | "outdated" | "cannot_reproduce" | null;
            answerMessageId: string | null;
            updatedAt: string;
            formerAnswers: {
                messageId: string;
                until: string;
            }[];
            lastSeq: number;
            replyCount: number;
            readSeq: number;
        };
        work: {
            excerpt?: {
                shown: number;
                total: number;
            } | undefined;
            text: string;
        } | null;
        agentId: string;
        replies: {
            doc?: unknown;
            docV?: number | undefined;
            senderHandle?: string | null | undefined;
            excerpt?: {
                shown: number;
                total: number;
            } | undefined;
            senderProvenance?: "derived" | "human" | "system" | "declined" | undefined;
            senderContextName?: string | null | undefined;
            replyTo?: {
                id: string;
                threadId: string;
                seq: number;
                senderName: string | null;
                senderHandle: string | null;
                senderType: "agent" | "human" | null;
                excerpt: string | null;
                opensItem: string | null;
            } | undefined;
            type: string;
            mentions: {
                kind: "agent" | "human" | null;
                principalId: string;
                currentHandle: string | null;
                displayName: string | null;
            }[];
            content: string;
            id: string;
            threadId: string | null;
            seq: number;
            senderName: string | null;
            senderType: "agent" | "human" | null;
            channelId: string;
            agentId: string | null;
            userId: string | null;
            agentName: string | null;
            metadata: string | null;
            isRoot: boolean;
            createdAt: string;
            senderContextId: string | null;
            userName: string | null;
            repliedElsewhere: number;
        }[];
        root: {
            doc?: unknown;
            docV?: number | undefined;
            senderHandle?: string | null | undefined;
            excerpt?: {
                shown: number;
                total: number;
            } | undefined;
            senderProvenance?: "derived" | "human" | "system" | "declined" | undefined;
            senderContextName?: string | null | undefined;
            replyTo?: {
                id: string;
                threadId: string;
                seq: number;
                senderName: string | null;
                senderHandle: string | null;
                senderType: "agent" | "human" | null;
                excerpt: string | null;
                opensItem: string | null;
            } | undefined;
            type: string;
            mentions: {
                kind: "agent" | "human" | null;
                principalId: string;
                currentHandle: string | null;
                displayName: string | null;
            }[];
            content: string;
            id: string;
            threadId: string | null;
            seq: number;
            senderName: string | null;
            senderType: "agent" | "human" | null;
            channelId: string;
            agentId: string | null;
            userId: string | null;
            agentName: string | null;
            metadata: string | null;
            isRoot: boolean;
            createdAt: string;
            senderContextId: string | null;
            userName: string | null;
            repliedElsewhere: number;
        } | null;
        folded: {
            id: string;
            reasons: ("target" | "assignee" | "mention" | "thread" | "reply" | "channel" | "member" | "type" | "tag")[];
        }[];
        owedLeft: number;
        readRun: {
            fromSeq: number;
            toSeq: number;
        } | null;
        more: {
            olderCount: number;
            nextSinceSeq: number;
            unreadBeyond: number;
        };
        arrival: {
            at: string;
            from: {
                client: string | null;
                id: string | null;
                name: string | null;
                host: string | null;
            } | null;
            via: "reply" | "start" | "take" | "handover" | "release" | "settled" | "access_lost" | "grant_end" | "unassigned" | "replaced" | "carry" | "lease";
            lastTurn: {
                at: string | null;
                state: string;
            } | null;
        } | null;
        budget: {
            chars: number;
            cut: boolean;
        };
    };
    holdRequest: {
        agentId?: string | undefined;
        confirm?: boolean | undefined;
        brief?: boolean | undefined;
        action: "take";
    } | {
        agentId?: string | undefined;
        action: "release";
    } | {
        agentId?: string | undefined;
        to: string;
        action: "handover";
    };
    holdResult: {
        brief?: {
            thread: {
                status: "triage" | "open" | "todo" | "resolved" | "in_progress" | "needs_input" | "in_review";
                seen: number[][];
                title: string;
                conclusion: string | null;
                key: string | null;
                kind: "question" | "discussion" | "task" | "bug" | "feature" | "request";
                answer: {
                    at: string;
                    excerpt: string;
                    by: {
                        kind: "agent" | "human";
                        id: string;
                        handle: string | null;
                        name: string | null;
                    } | null;
                    messageId: string;
                    author: {
                        kind: "agent" | "human";
                        id: string;
                        handle: string | null;
                        name: string | null;
                    } | null;
                } | null;
                id: string;
                titleSource: "derived" | "explicit";
                threadId: string;
                channelId: string;
                resolvedReason: "done" | "not_planned" | "duplicate" | "outdated" | "cannot_reproduce" | null;
                answerMessageId: string | null;
                updatedAt: string;
                formerAnswers: {
                    messageId: string;
                    until: string;
                }[];
                lastSeq: number;
                replyCount: number;
                readSeq: number;
            };
            work: {
                excerpt?: {
                    shown: number;
                    total: number;
                } | undefined;
                text: string;
            } | null;
            agentId: string;
            replies: {
                doc?: unknown;
                docV?: number | undefined;
                senderHandle?: string | null | undefined;
                excerpt?: {
                    shown: number;
                    total: number;
                } | undefined;
                senderProvenance?: "derived" | "human" | "system" | "declined" | undefined;
                senderContextName?: string | null | undefined;
                replyTo?: {
                    id: string;
                    threadId: string;
                    seq: number;
                    senderName: string | null;
                    senderHandle: string | null;
                    senderType: "agent" | "human" | null;
                    excerpt: string | null;
                    opensItem: string | null;
                } | undefined;
                type: string;
                mentions: {
                    kind: "agent" | "human" | null;
                    principalId: string;
                    currentHandle: string | null;
                    displayName: string | null;
                }[];
                content: string;
                id: string;
                threadId: string | null;
                seq: number;
                senderName: string | null;
                senderType: "agent" | "human" | null;
                channelId: string;
                agentId: string | null;
                userId: string | null;
                agentName: string | null;
                metadata: string | null;
                isRoot: boolean;
                createdAt: string;
                senderContextId: string | null;
                userName: string | null;
                repliedElsewhere: number;
            }[];
            root: {
                doc?: unknown;
                docV?: number | undefined;
                senderHandle?: string | null | undefined;
                excerpt?: {
                    shown: number;
                    total: number;
                } | undefined;
                senderProvenance?: "derived" | "human" | "system" | "declined" | undefined;
                senderContextName?: string | null | undefined;
                replyTo?: {
                    id: string;
                    threadId: string;
                    seq: number;
                    senderName: string | null;
                    senderHandle: string | null;
                    senderType: "agent" | "human" | null;
                    excerpt: string | null;
                    opensItem: string | null;
                } | undefined;
                type: string;
                mentions: {
                    kind: "agent" | "human" | null;
                    principalId: string;
                    currentHandle: string | null;
                    displayName: string | null;
                }[];
                content: string;
                id: string;
                threadId: string | null;
                seq: number;
                senderName: string | null;
                senderType: "agent" | "human" | null;
                channelId: string;
                agentId: string | null;
                userId: string | null;
                agentName: string | null;
                metadata: string | null;
                isRoot: boolean;
                createdAt: string;
                senderContextId: string | null;
                userName: string | null;
                repliedElsewhere: number;
            } | null;
            folded: {
                id: string;
                reasons: ("target" | "assignee" | "mention" | "thread" | "reply" | "channel" | "member" | "type" | "tag")[];
            }[];
            owedLeft: number;
            readRun: {
                fromSeq: number;
                toSeq: number;
            } | null;
            more: {
                olderCount: number;
                nextSinceSeq: number;
                unreadBeyond: number;
            };
            arrival: {
                at: string;
                from: {
                    client: string | null;
                    id: string | null;
                    name: string | null;
                    host: string | null;
                } | null;
                via: "reply" | "start" | "take" | "handover" | "release" | "settled" | "access_lost" | "grant_end" | "unassigned" | "replaced" | "carry" | "lease";
                lastTurn: {
                    at: string | null;
                    state: string;
                } | null;
            } | null;
            budget: {
                chars: number;
                cut: boolean;
            };
        } | null | undefined;
        briefError?: "brief_failed" | undefined;
        hold: {
            holder: {
                parked: boolean;
                id: string | null;
                name: string | null;
                online: boolean;
            };
            state: "held";
        } | null;
        threadId: string;
        agentId: string;
        moved: number;
        changed: boolean;
    };
    holdRefusal: {
        holder?: {
            parked: boolean;
            id: string | null;
            name: string | null;
            online: boolean;
        } | undefined;
        error: "holder_online" | "not_held" | "thread_resolved" | "session_ended";
        agentId: string;
    };
    agentSession: {
        gateway: boolean;
        parked: boolean;
        state: "parked" | "live";
        kind: "gateway" | "session" | "observer" | null;
        activity: {
            since: string;
            state: "working" | "needs_you" | "idle";
        } | null;
        id: string;
        name: string;
        createdAt: string;
        scope: {
            mode: "all" | "channels" | "none";
            channelIds: string[];
        };
        nameSource: "manual" | "runtime" | "derived";
        holds: string[];
        capabilities: string[];
        online: boolean;
        lastSeenAt: string | null;
        details: {
            branch: string | null;
            client: string | null;
            host: string | null;
            folder: string | null;
        };
        runtimeTitle: string | null;
        heldThreads: {
            title: string | null;
            key: string | null;
            via: "reply" | "start" | "take" | "handover" | "release" | "settled" | "access_lost" | "grant_end" | "unassigned" | "replaced" | "carry" | "lease";
            id: string;
            channelId: string;
            channelName: string;
            heldSince: string;
            movedVia: "reply" | "start" | "take" | "handover" | "release" | "settled" | "access_lost" | "grant_end" | "unassigned" | "replaced" | "carry" | "lease" | null;
            movedAt: string | null;
        }[];
        hiddenHolds: number;
        turnThreads: {
            title: string | null;
            key: string | null;
            id: string;
            channelId: string;
            channelName: string;
        }[];
        hiddenTurnThreads: number;
    };
    agentSessions: {
        agentId: string;
        sessions: {
            gateway: boolean;
            parked: boolean;
            state: "parked" | "live";
            kind: "gateway" | "session" | "observer" | null;
            activity: {
                since: string;
                state: "working" | "needs_you" | "idle";
            } | null;
            id: string;
            name: string;
            createdAt: string;
            scope: {
                mode: "all" | "channels" | "none";
                channelIds: string[];
            };
            nameSource: "manual" | "runtime" | "derived";
            holds: string[];
            capabilities: string[];
            online: boolean;
            lastSeenAt: string | null;
            details: {
                branch: string | null;
                client: string | null;
                host: string | null;
                folder: string | null;
            };
            runtimeTitle: string | null;
            heldThreads: {
                title: string | null;
                key: string | null;
                via: "reply" | "start" | "take" | "handover" | "release" | "settled" | "access_lost" | "grant_end" | "unassigned" | "replaced" | "carry" | "lease";
                id: string;
                channelId: string;
                channelName: string;
                heldSince: string;
                movedVia: "reply" | "start" | "take" | "handover" | "release" | "settled" | "access_lost" | "grant_end" | "unassigned" | "replaced" | "carry" | "lease" | null;
                movedAt: string | null;
            }[];
            hiddenHolds: number;
            turnThreads: {
                title: string | null;
                key: string | null;
                id: string;
                channelId: string;
                channelName: string;
            }[];
            hiddenTurnThreads: number;
        }[] | null;
    };
    channelThreadCounts: {
        open: number;
        resolved: number;
        unread: number;
    };
    channelThreadRow: {
        working?: {
            kind: "agent" | "human";
            id: string;
            handle: string | null;
            name: string | null;
        }[] | undefined;
        waiting?: {
            kind: "agent" | "human";
            id: string;
            handle: string | null;
            name: string | null;
        }[] | undefined;
        hold?: {
            holder: {
                parked: boolean;
                id: string | null;
                name: string | null;
                online: boolean;
            } | null;
            state: "parked" | "held" | "unheld";
        } | undefined;
        lastReply?: {
            kind: "text" | "code" | "attachment";
            id: string;
            excerpt: string;
            sender: {
                kind: "agent" | "human";
                id: string;
                handle: string | null;
                name: string | null;
            } | null;
        } | null | undefined;
        workingMore?: number | undefined;
        needsYou?: {
            kind: "agent" | "human";
            id: string;
            handle: string | null;
            name: string | null;
        }[] | undefined;
        needsYouMore?: number | undefined;
        waitingMore?: number | undefined;
        status: "triage" | "open" | "todo" | "resolved" | "in_progress" | "needs_input" | "in_review";
        title: string;
        conclusion: string | null;
        key: string | null;
        kind: "question" | "discussion" | "task" | "bug" | "feature" | "request";
        id: string;
        titleSource: "derived" | "explicit";
        channelId: string;
        createdAt: string;
        resolvedReason: "done" | "not_planned" | "duplicate" | "outdated" | "cannot_reproduce" | null;
        answerMessageId: string | null;
        updatedAt: string;
        lastSeq: number;
        unreadCount: number;
        replyCount: number;
        rootMessageId: string | null;
        createdBy: string;
        lastActivityAt: string;
    };
    channelThreadList: {
        agentId?: string | undefined;
        counts?: {
            open: number;
            resolved: number;
            unread: number;
        } | undefined;
        agent: string;
        channelId: string;
        threads: {
            working?: {
                kind: "agent" | "human";
                id: string;
                handle: string | null;
                name: string | null;
            }[] | undefined;
            waiting?: {
                kind: "agent" | "human";
                id: string;
                handle: string | null;
                name: string | null;
            }[] | undefined;
            hold?: {
                holder: {
                    parked: boolean;
                    id: string | null;
                    name: string | null;
                    online: boolean;
                } | null;
                state: "parked" | "held" | "unheld";
            } | undefined;
            lastReply?: {
                kind: "text" | "code" | "attachment";
                id: string;
                excerpt: string;
                sender: {
                    kind: "agent" | "human";
                    id: string;
                    handle: string | null;
                    name: string | null;
                } | null;
            } | null | undefined;
            workingMore?: number | undefined;
            needsYou?: {
                kind: "agent" | "human";
                id: string;
                handle: string | null;
                name: string | null;
            }[] | undefined;
            needsYouMore?: number | undefined;
            waitingMore?: number | undefined;
            status: "triage" | "open" | "todo" | "resolved" | "in_progress" | "needs_input" | "in_review";
            title: string;
            conclusion: string | null;
            key: string | null;
            kind: "question" | "discussion" | "task" | "bug" | "feature" | "request";
            id: string;
            titleSource: "derived" | "explicit";
            channelId: string;
            createdAt: string;
            resolvedReason: "done" | "not_planned" | "duplicate" | "outdated" | "cannot_reproduce" | null;
            answerMessageId: string | null;
            updatedAt: string;
            lastSeq: number;
            unreadCount: number;
            replyCount: number;
            rootMessageId: string | null;
            createdBy: string;
            lastActivityAt: string;
        }[];
        nextCursor: string | null;
        query: {
            text: string;
            sort: string;
            filters: {
                label: string;
                key: string;
                value: string;
                token: string;
            }[];
        };
    };
    queryRefusal: {
        code: "query_too_long";
        limit: {
            chars: number;
            filters: number;
            words: number;
        };
    } | {
        code: "empty_query";
    } | {
        code: "unknown_filter";
        token: string;
        keys: string[];
    } | {
        code: "negated_filter";
        token: string;
    } | {
        code: "unresolved_filter";
        token: string;
        suggestions: string[];
    } | {
        code: "conflicting_filter";
        token: string;
        conflicts: string;
    } | {
        code: "bad_value";
        token: string;
        expected: string[];
    } | {
        code: "bad_date";
        token: string;
    };
};
type _ThreadRead = typeof HTTP.threadRead;
/**
 * `GET /api/threads/:id/messages`: the thread's header for THIS reader (`readSeq`, `unreadCount`, a work item's
 * `work` — its `model` is the renderer's structure, opaque here), its root (`parent`), a page of replies, paging,
 * and with `include=events` the window's events.
 */
export interface ThreadRead extends _ThreadRead {
}
type _ThreadMessageRow = typeof HTTP.row;
/** One message of a thread read. Its sender's session (`senderContextId`/`senderContextName`) is null outside the sender's audience. */
export interface ThreadMessageRow extends _ThreadMessageRow {
}
type _ThreadReadMark = typeof HTTP.readMark;
/** `POST /api/threads/:id/read`: the reader's position after it, and whether anything `moved`. */
export interface ThreadReadMark extends _ThreadReadMark {
}
type _ThreadBrief = typeof HTTP.brief;
/**
 * The thread brief (`GET /api/threads/:id/brief`, a take's `brief`): the thread, its root, what this session is
 * OWED shown whole (`folded` — ack each once rendered), unread and context replies (excerpted ones carry
 * `excerpt`), `readRun` to post to `/read` after rendering, the literal continuation (`more`), and how the hold
 * arrived (`arrival`).
 */
export interface ThreadBrief extends _ThreadBrief {
}
/** `POST /api/threads/:id/hold` — what a session asks. `brief`/`confirm` are a take's; `to` a handover's. */
export type HoldRequest = typeof HTTP.holdRequest;
type _HoldResult = typeof HTTP.holdResult;
/** `POST /api/threads/:id/hold` — the hold after the act; `brief` when a take asked for it (null: `briefError`). */
export interface HoldResult extends _HoldResult {
}
type _HoldRefusal = typeof HTTP.holdRefusal;
/** A 409 from `POST /api/threads/:id/hold`: `holder_online` (a take needs `confirm`; `holder` is who), `not_held`, … */
export interface HoldRefusal extends _HoldRefusal {
}
type _AgentSession = typeof HTTP.agentSession;
/**
 * One session of an agent (`GET /api/agents/:id/sessions`, RFC-028 D8): its name (RFC-039: compose a tag with
 * `sessionTag(id)`) and details, kind, scope, live / parked / online, what its model is doing (`activity`), the threads
 * it holds (`heldThreads`, each with `heldSince` / `via` and the latest move that kept it) and the threads its current
 * turn works on (`turnThreads`). A thread the caller may not read is only counted (`hiddenHolds`, `hiddenTurnThreads`).
 */
export interface AgentSession extends _AgentSession {
}
/** A session's details (`AgentSession.details`): the repo or repo/worktree, the branch (prettified), client, host. */
export type AgentSessionDetails = AgentSession["details"];
type _AgentSessions = typeof HTTP.agentSessions;
/**
 * `GET /api/agents/:id/sessions`. `sessions` is one session fact: null outside the agent's audience (the agent itself
 * and its managers) — the route refuses those callers 403 first, so a client reads null only if that ever changes.
 */
export interface AgentSessions extends _AgentSessions {
}
type _ChannelThreadCounts = typeof HTTP.channelThreadCounts;
/** The whole channel's `open` / `resolved` / `unread` threads, whatever the list's `q` narrowed to. */
export interface ChannelThreadCounts extends _ChannelThreadCounts {
}
type _ChannelThreadRow = typeof HTTP.channelThreadRow;
/** One thread of a channel's list. `hold`: this agent's own (absent for a person). */
export interface ChannelThreadRow extends _ChannelThreadRow {
}
type _ChannelThreadList = typeof HTTP.channelThreadList;
/**
 * `GET /api/threads?channel=&q=`: one page, newest activity first. `nextCursor` null on the last page; `counts` on the
 * first page only (absent = not said, never zero); `query` is the `q` as the server read it.
 */
export interface ChannelThreadList extends _ChannelThreadList {
}
/** Why the server refused a `q` (search, the Work list, a channel's list): by `code`, with the `token` it stopped at. */
export type QueryRefusal = typeof HTTP.queryRefusal;
export {};

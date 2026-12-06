/** How many sender hues there are: a client's own palette has exactly this many, in the order above. */
export declare const SENDER_HUE_COUNT: 4;
/** 0 cyan, 1 pink, 2 lime, 3 peach. */
export type SenderHueIndex = 0 | 1 | 2 | 3;
/** A sender id (`agentId ?? userId`) → its hue's index; no id → undefined. */
export declare const senderHueIndex: (id: string | null | undefined) => SenderHueIndex | undefined;

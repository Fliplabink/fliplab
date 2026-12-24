import { params } from "@infer/config";
import { duration } from "@/lib/doc-values";

/** When a miner's stake is free. The same words as in the docs. */
export const stakeRule = `The stake comes back at once if there is no paid job from the last ${duration(params.dispute.challengeWindow)}, no unfinished work and no open dispute. Otherwise it comes back as soon as that is over.`;
/** Whether the registry's own waiting time still runs. It is 0 at the default setting, so a clock that is a little behind must not lock the button. */
export const waits = (until: number | null, now: number | null) => until !== null && now !== null && now + 60 < until;

import type { BbPluginApi, PluginTurnFailedEvent } from "@get-bb/plugin-sdk";
import { findRequest } from "./continuations.js";
import {
  retryAvailabilityMethod,
  retryAvailabilitySchema,
  type RetryAvailability,
} from "./retry-contract.js";

/**
 * A turn that waited this long for a signed-in account is left to the user.
 * Someone has to sign in, so it spans a weekend away from the computer.
 */
export const ACCOUNT_WAIT_LIMIT_MS = 72 * 60 * 60_000;

const KEY_PREFIX = "account-wait:";

/**
 * The thread's last request that found every pooled account signed out. A wait
 * unless the same chain had one before (`used`). Never closed: it stops applying
 * when a newer request, such as the sent continuation, becomes the latest one.
 */
export interface AccountWait {
  requestId: string;
  originalRequestId: string;
  seq: number;
  since: number;
  used: boolean;
}

/** Asks the routing plugin (Account Pooler) about a failed request; no model call. */
export async function readAvailability(
  bb: BbPluginApi,
  input: { threadId: string; requestId: string },
) {
  let availability: RetryAvailability = { kind: "not-routed" };
  const sources = await bb.sdk.plugins.experimental_discoverRpc({
    method: retryAvailabilityMethod,
  });
  for (const source of sources) {
    try {
      const result = retryAvailabilitySchema.parse(
        await bb.sdk.plugins.callRpc({
          pluginId: source.pluginId,
          method: retryAvailabilityMethod,
          input,
          outputSchema: retryAvailabilitySchema as never,
          signal: AbortSignal.timeout(5_000),
        }),
      );
      if (result.kind !== "not-routed") return result;
    } catch (error) {
      bb.log.warn(`Retry availability failed for ${input.threadId}: ${String(error)}`);
      availability = { kind: "unavailable", reason: "source-unavailable" };
    }
  }
  return availability;
}

export function createAccountWaits(bb: BbPluginApi, now: () => number) {
  const waits = new Map<string, AccountWait>();

  return {
    async init() {
      for (const key of await bb.storage.kv.list(KEY_PREFIX)) {
        const wait = await bb.storage.kv.get<AccountWait>(key);
        if (wait !== undefined) waits.set(key.slice(KEY_PREFIX.length), wait);
      }
    },
    async start({ threadId, requestId }: Pick<PluginTurnFailedEvent, "threadId" | "requestId">) {
      const request = await findRequest(bb, threadId, requestId);
      const known = waits.get(threadId);
      if (request === undefined || request.seq <= (known?.seq ?? 0)) return "superseded";
      const originalRequestId = request.retryOfRequestId ?? requestId;
      const used = known?.originalRequestId === originalRequestId;
      const wait = { requestId, originalRequestId, seq: request.seq, since: now(), used };
      waits.set(threadId, wait);
      await bb.storage.kv.set(`${KEY_PREFIX}${threadId}`, wait);
      return used ? "account-wait-used" : "waiting-for-account";
    },
    find(threadId: string, requestId: string) {
      const wait = waits.get(threadId);
      return wait?.requestId === requestId ? wait : null;
    },
  };
}

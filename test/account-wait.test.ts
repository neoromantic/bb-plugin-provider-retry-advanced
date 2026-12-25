import { describe, expect, it } from "bun:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import { ACCOUNT_WAIT_LIMIT_MS } from "../src/account-wait.js";
import { SCAN_INTERVAL_MS, type ScanReport } from "../src/recovery.js";
import { retryAvailabilityMethod, type RetryAvailability } from "../src/retry-contract.js";
import { FAILURES, FakeCore, OPUS_ULTRACODE, nextRecheck } from "./fake-core.js";

const PLUGIN_ID = "provider-retry-advanced";
const SIGNED_OUT: RetryAvailability = { kind: "unavailable", reason: "authentication" };
const READY: RetryAvailability = { kind: "ready" };
const RETRY_REASON = "Account signed in";

async function setup(settings: Record<string, boolean> = {}) {
  const core = new FakeCore();
  let pool: RetryAvailability | Error = SIGNED_OUT;
  let reachable = true;
  let duringList: (() => Promise<void>) | null = null;
  let duringAvailability: (() => Promise<void>) | null = null;
  const sdk = core.sdk();

  async function load(kv: Array<[string, unknown]>) {
    const host = createFakePluginHost({
      pluginId: PLUGIN_ID,
      settings,
      sdk: {
        ...sdk,
        threads: {
          ...sdk.threads,
          list: async (args: Parameters<typeof sdk.threads.list>[0]) => {
            const rows = await sdk.threads.list(args);
            const during = duringList;
            duringList = null;
            await during?.();
            return rows;
          },
        },
        plugins: {
          experimental_discoverRpc: async () => [
            {
              pluginId: "account-pool",
              displayName: "Account Pooler",
              method: retryAvailabilityMethod,
            },
          ],
          callRpc: async () => {
            if (pool instanceof Error) throw pool;
            const answer = pool;
            const during = duringAvailability;
            duringAvailability = null;
            await during?.();
            return answer;
          },
        },
      } as never,
    });
    for (const [key, value] of kv) await host.bb.storage.kv.set(key, value);
    await createPlugin({
      probe: async () =>
        reachable ? { reachable, detail: "HTTP 405" } : { reachable, detail: "ENOTFOUND" },
      now: () => core.now,
    })(host.bb);
    core.hook = (context) =>
      host.harness.registrations.hooks["message.dispatch"]!(context as never);
    core.onRowCancelled = (row) =>
      host.harness.behavior.emitThreadEvent("message.cancelled", { entry: row } as never);
    return host;
  }
  let host = await load([["armed", { at: 0 }]]);
  let retriesBefore = 0;
  const retries = () => host.harness.inspection.sdk.callsTo("threads.retry").map(([args]) => args);

  return {
    core,
    retries,
    retryCount: () => retriesBefore + retries().length,
    setPool: (value: RetryAvailability | Error) => {
      pool = value;
    },
    setReachable: (value: boolean) => {
      reachable = value;
    },
    duringList: (run: () => Promise<void>) => {
      duringList = run;
    },
    duringAvailability: (run: () => Promise<void>) => {
      duringAvailability = run;
    },
    cli: async (...args: string[]) => {
      const result = await host.harness.runCli(args);
      expect(result.exitCode, result.stderr).toBe(0);
      return result.stdout ?? "";
    },
    async reload() {
      const kv: Array<[string, unknown]> = [];
      for (const key of await host.bb.storage.kv.list(""))
        kv.push([key, await host.bb.storage.kv.get(key)]);
      retriesBefore += retries().length;
      await host.harness.dispose();
      host = await load(kv);
    },
    limitHost(
      hostId: string,
      refusal: Record<string, string> = { action: "wait", reason: "Machine is full" },
    ) {
      const hook = core.hook!;
      core.hook = async (context) => {
        const verdict = await hook(context);
        const { environmentHostId } = core.thread(
          (context as { thread: { id: string } }).thread.id,
        );
        return (verdict as { action: string }).action === "proceed" && environmentHostId === hostId
          ? refusal
          : verdict;
      };
      return async () => {
        core.hook = hook;
        await core.drain();
      };
    },
    rechecked: () => nextRecheck(host.bb),
    async notification(id: string) {
      core.startTurn(id, {
        input: [{ type: "text", text: "[bb system] child done", mentions: [] }],
        execution: OPUS_ULTRACODE,
        initiator: "system",
      });
      const { thread, lastAssistantText } = core.reply(id, "OK");
      await this.idle(thread, lastAssistantText);
    },
    start(id: string) {
      core.addThread({ id, providerId: "claude-code" });
      return core.startTurn(id, {
        input: [{ type: "text", text: "Task", mentions: [] }],
        execution: OPUS_ULTRACODE,
      });
    },
    async fail(
      id: string,
      failure: (typeof FAILURES)[keyof typeof FAILURES] = FAILURES.poolNoAccount,
    ) {
      const request = core.lastRequest(id)!.data as { requestId: string; retryAttempt?: number };
      core.failTurn(id, failure);
      const { errors } = await host.harness.behavior.emitThreadEvent("turn.failed", {
        threadId: id,
        requestId: request.requestId,
        turnId: null,
        errorInfo: failure.errorInfo,
        rateLimits: null,
        inputAccepted: true,
        attemptNumber: request.retryAttempt ?? 1,
      } as never);
      expect(errors).toEqual([]);
    },
    async idle(thread: Record<string, unknown>, lastAssistantText: string) {
      const { errors } = await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread,
        lastAssistantText,
      } as never);
      expect(errors).toEqual([]);
    },
    async scan(id: string) {
      core.now += SCAN_INTERVAL_MS;
      const result = await host.harness.runCli(["scan", "--json"]);
      expect(result.exitCode, result.stderr).toBe(0);
      const found = (JSON.parse(result.stdout ?? "") as ScanReport).entries.find(
        (e) => e.threadId === id,
      );
      return found === undefined ? null : `${found.state}: ${found.reason}`;
    },
  };
}

const WAITING = "waiting: waiting-for-account (authentication)";

describe("waiting for a signed-in Account Pooler account", () => {
  it("2026-12-25: both sign-ins dead, a forced check refused again, one account signed in, one continuation", async () => {
    const t = await setup();
    const errors: Record<string, string | null> = {
      first: "invalid_grant: Refresh token expired",
      second: "invalid_grant: Refresh token expired",
    };
    const sync = () => t.setPool(Object.values(errors).includes(null) ? READY : SIGNED_OUT);
    sync();
    t.start("thr_s");
    await t.fail("thr_s");
    expect(await t.scan("thr_s")).toBe(WAITING);

    errors.second = "invalid_grant: Refresh token expired (forced check)";
    sync();
    expect(await t.scan("thr_s")).toBe(WAITING);
    t.core.now += 60 * 60 * 60_000;
    expect(await t.scan("thr_s")).toBe(WAITING);
    expect(t.retries()).toEqual([]);

    errors.second = null;
    sync();
    const failed = t.core.lastRequest("thr_s")!.data.requestId;
    expect(await t.scan("thr_s")).toBe("resumed: resumed");
    expect(t.retries()).toEqual([
      { threadId: "thr_s", turnRequestId: failed, reason: RETRY_REASON },
    ]);

    errors.first = null;
    sync();
    expect(await t.scan("thr_s")).toBeNull();
    t.core.completeTurn("thr_s");
    expect(await t.scan("thr_s")).toBeNull();
    expect(t.retries()).toHaveLength(1);
  });

  it("neither loses nor doubles the continuation when the network times out after the sign-in", async () => {
    const t = await setup();
    t.start("thr_n");
    await t.fail("thr_n");
    t.setPool(READY);
    t.setReachable(false);
    expect(await t.scan("thr_n")).toBe("resumed: resumed");
    await t.fail("thr_n", FAILURES.claudePooler);
    for (let i = 0; i < 3; i++)
      expect(await t.scan("thr_n")).toBe(
        "waiting: waiting-for-connectivity (anthropic: ENOTFOUND)",
      );
    expect(t.retries()).toHaveLength(1);

    t.setReachable(true);
    expect(await t.scan("thr_n")).toBe("resumed: resumed");
    expect(await t.scan("thr_n")).toBeNull();
    await t.fail("thr_n", FAILURES.claudePooler);
    expect(await t.scan("thr_n")).toBe("resumed: resumed");
    t.core.completeTurn("thr_n");
    expect(await t.scan("thr_n")).toBeNull();
    expect(t.retries().map((args) => (args as { reason: string }).reason)).toEqual([
      RETRY_REASON,
      "Connectivity restored",
      "Connectivity restored",
    ]);
  });

  it("waits when a turn resumed after a lost network finds the pool signed out", async () => {
    const t = await setup();
    const original = t.start("thr_a");
    t.setReachable(false);
    await t.fail("thr_a", FAILURES.claudePooler);
    expect(await t.scan("thr_a")).toBe("waiting: waiting-for-connectivity (anthropic: ENOTFOUND)");
    t.setReachable(true);
    expect(await t.scan("thr_a")).toBe("resumed: resumed");

    await t.fail("thr_a");
    expect(await t.cli("explain", "thr_a")).toContain("waiting-for-account (authentication)");
    for (let i = 0; i < 3; i++) expect(await t.scan("thr_a")).toBe(WAITING);
    expect(await t.cli("status", "thr_a")).toContain("waiting-for-account (authentication)");
    expect(t.retries()).toHaveLength(1);

    t.setPool(READY);
    const failed = t.core.lastRequest("thr_a")!.data.requestId;
    expect(await t.scan("thr_a")).toBe("resumed: resumed");
    expect(t.retries().slice(1)).toEqual([
      { threadId: "thr_a", turnRequestId: failed, reason: RETRY_REASON },
    ]);
    expect(t.core.lastRequest("thr_a")!.data.retryOfRequestId).toBe(original);
    expect(await t.cli("explain", "thr_a")).toContain(RETRY_REASON);

    expect(await t.scan("thr_a")).toBeNull();
    t.core.completeTurn("thr_a");
    expect(await t.scan("thr_a")).toBeNull();
    expect(t.retries()).toHaveLength(2);
  });

  it("continues each of several broken threads exactly once", async () => {
    const t = await setup();
    const ids = ["thr_1", "thr_2", "thr_3"];
    for (const id of ids) {
      t.start(id);
      await t.fail(id);
    }
    t.setPool(READY);
    await t.scan("thr_1");
    await t.scan("thr_1");
    expect(
      t
        .retries()
        .map((args) => (args as { threadId: string }).threadId)
        .sort(),
    ).toEqual(ids);
  });

  it("does not wait again when the continued turn finds the pool signed out again, even after a reload", async () => {
    const t = await setup();
    t.start("thr_b");
    await t.fail("thr_b");
    t.setPool(READY);
    expect(await t.scan("thr_b")).toBe("resumed: resumed");
    t.setPool(SIGNED_OUT);
    await t.reload();
    await t.fail("thr_b");
    expect(await t.cli("explain", "thr_b")).toContain("account-wait-used");
    t.setPool(READY);
    await t.scan("thr_b");
    expect(t.retryCount()).toBe(1);
  });

  it("starts a new wait for a later request on the same thread", async () => {
    const t = await setup();
    t.start("thr_c");
    await t.fail("thr_c");
    t.setPool(READY);
    await t.scan("thr_c");
    t.core.completeTurn("thr_c");
    t.setPool(SIGNED_OUT);
    t.core.startTurn("thr_c", { input: [], execution: OPUS_ULTRACODE });
    await t.fail("thr_c");
    expect(await t.scan("thr_c")).toBe(WAITING);
    t.setPool(READY);
    expect(await t.scan("thr_c")).toBe("resumed: resumed");
    expect(t.retryCount()).toBe(2);
  });

  it.each(["running", "completed", "failed for another reason"])(
    "does nothing when a new turn started while waiting (%s)",
    async (outcome) => {
      const t = await setup();
      t.start("thr_d");
      await t.fail("thr_d");
      expect(await t.scan("thr_d")).toBe(WAITING);
      t.core.startTurn("thr_d", { input: [], execution: OPUS_ULTRACODE });
      if (outcome === "completed") t.core.completeTurn("thr_d");
      if (outcome === "failed for another reason") await t.fail("thr_d", FAILURES.billing);
      t.setPool(READY);
      await t.scan("thr_d");
      await t.scan("thr_d");
      expect(t.retries()).toEqual([]);
    },
  );

  it("does nothing while held or after a cancel, and continues after a release", async () => {
    const t = await setup();
    t.start("thr_e");
    await t.fail("thr_e");
    await t.cli("hold", "thr_e");
    t.setPool(READY);
    expect(await t.scan("thr_e")).toBe("skipped: held");
    await t.cli("release", "thr_e");
    await t.cli("cancel", "thr_e");
    expect(await t.scan("thr_e")).toBe("skipped: cancelled");
    expect(t.retries()).toEqual([]);
    await t.cli("release", "thr_e");
    expect(await t.scan("thr_e")).toBe("resumed: resumed");
  });

  it("starts no wait on a held thread", async () => {
    const t = await setup();
    t.start("thr_held");
    await t.cli("hold", "thr_held");
    await t.fail("thr_held");
    await t.cli("release", "thr_held");
    t.setPool(READY);
    expect(await t.scan("thr_held")).toBe("skipped: not-transport:rate-limit");
    expect(t.retries()).toEqual([]);
  });

  it("keeps the wait and its start time across a reload, and outlasts a pool that is still loading", async () => {
    const t = await setup();
    t.start("thr_f");
    await t.fail("thr_f");
    t.core.now += ACCOUNT_WAIT_LIMIT_MS - 3 * SCAN_INTERVAL_MS;
    await t.reload();
    t.setPool(new Error("plugin is not running"));
    expect(await t.scan("thr_f")).toBe("waiting: waiting-for-account (source-unavailable)");
    t.setPool(READY);
    expect(await t.scan("thr_f")).toBe("resumed: resumed");
    expect(t.retryCount()).toBe(1);
  });

  it("gives up after the limit and says why", async () => {
    const t = await setup();
    t.start("thr_g");
    await t.fail("thr_g");
    t.core.now += ACCOUNT_WAIT_LIMIT_MS;
    t.setPool(READY);
    const expired = "account-wait-expired (no signed-in account for 72 hours)";
    expect(await t.scan("thr_g")).toBe(`skipped: ${expired}`);
    expect(await t.cli("status", "thr_g")).toContain(expired);
    expect(await t.cli("explain", "thr_g")).toContain(expired);
    expect(t.retries()).toEqual([]);
  });

  it("waits for a reset when the signed-in account is over its limit", async () => {
    const t = await setup();
    t.start("thr_h");
    await t.fail("thr_h");
    const retryAt = t.core.now + 3 * SCAN_INTERVAL_MS;
    t.setPool({ kind: "blocked", retryAt });
    expect(await t.scan("thr_h")).toBe(
      `waiting: waiting-for-account (limit resets ${new Date(retryAt).toISOString()})`,
    );
    expect(t.retries()).toEqual([]);
  });

  it("tries again at the next scan when core refused the continuation", async () => {
    const t = await setup();
    t.start("thr_i");
    await t.fail("thr_i");
    t.setPool(READY);
    const release = t.limitHost("host_local", { action: "reject", message: "busy" });
    expect(await t.scan("thr_i")).toBe("skipped: core:dispatch_rejected");
    await release();
    expect(await t.scan("thr_i")).toBe("resumed: resumed");
  });

  it("does not also send the request back as an unfinished one", async () => {
    const t = await setup({ unfinishedFollowUp: true });
    t.start("thr_j");
    await t.fail("thr_j");
    t.setPool(READY);
    await t.scan("thr_j");
    const requests = () =>
      t.core.events.get("thr_j")!.filter((e) => e.type === "client/turn/requested").length;
    const { thread, lastAssistantText } = t.core.reply("thr_j", "Done");
    await t.idle(thread, lastAssistantText);
    expect(requests()).toBe(2);
  });

  describe("a continuation BB queued behind a full machine", () => {
    async function queued() {
      const t = await setup();
      t.start("thr_q");
      await t.fail("thr_q");
      const release = t.limitHost("host_local");
      t.setPool(READY);
      expect(await t.scan("thr_q")).toBe("resumed: resumed");
      expect(await t.scan("thr_q")).toBe("skipped: retry-queued");
      expect(t.core.queue).toHaveLength(1);
      expect(t.retryCount()).toBe(1);
      return { ...t, release };
    }

    it.each(["the pool is empty again", "the time limit has passed"])(
      "goes out when its turn comes, fails once more and is not repeated: %s",
      async (when) => {
        const t = await queued();
        t.setPool(SIGNED_OUT);
        if (when === "the time limit has passed") t.core.now += ACCOUNT_WAIT_LIMIT_MS;
        await t.release();
        expect(t.core.thread("thr_q").status).toBe("active");
        await t.fail("thr_q");
        expect(await t.cli("explain", "thr_q")).toContain("account-wait-used");
        t.setPool(READY);
        for (let i = 0; i < 3; i++) await t.scan("thr_q");
        expect(t.retryCount()).toBe(1);
        expect(t.core.queue).toEqual([]);
        expect(t.core.thread("thr_q").status).toBe("error");
      },
    );

    it("is not lost by a hold and a release", async () => {
      const t = await queued();
      await t.cli("hold", "thr_q");
      expect(t.core.queue).toEqual([]);
      await t.cli("release", "thr_q");
      await t.release();
      expect(await t.scan("thr_q")).toBe("resumed: resumed");
      expect(t.core.thread("thr_q").status).toBe("active");
    });
  });

  it("five threads queued on a full machine do not hold back a sixth on a free one", async () => {
    const t = await setup();
    const busy = Array.from({ length: 5 }, (_, i) => `thr_busy_${i}`);
    for (const id of [...busy, "thr_free"]) {
      t.start(id);
      await t.fail(id);
    }
    t.core.setThread("thr_free", { environmentHostId: "host_free" });
    const release = t.limitHost("host_local");
    t.setPool(READY);
    expect(await t.scan("thr_free")).toStartWith("waiting: waiting-for-next-scan");
    expect(await t.scan("thr_free")).toBe("resumed: resumed");
    expect(t.core.thread("thr_free").status).toBe("active");
    await t.scan("thr_free");
    expect(t.core.queue.map((row) => row.threadId)).toEqual(busy);
    expect(t.retryCount()).toBe(6);
    await release();
    expect(busy.map((id) => t.core.thread(id).status)).toEqual(busy.map(() => "active"));
  });

  it("queues nothing for an offline machine, gives it no place in the batch and continues after it reconnects", async () => {
    const t = await setup();
    const ids = Array.from({ length: 5 }, (_, i) => `thr_off_${i}`);
    for (const id of [...ids, "thr_on"]) {
      t.start(id);
      await t.fail(id);
    }
    t.core.setThread("thr_on", { environmentHostId: "host_on" });
    await t.core.setHostOnline("host_local", false);
    t.setPool(READY);
    expect(await t.scan("thr_on")).toBe("resumed: resumed");
    expect(await t.scan(ids[0]!)).toStartWith("waiting: waiting-for-machine");
    expect(t.core.queue).toEqual([]);
    await t.core.setHostOnline("host_local", true);
    expect(await t.scan(ids[0]!)).toBe("resumed: resumed");
    expect(t.retryCount()).toBe(6);
  });

  it.each(["Account signed in", "Rate limited", "Connectivity restored", "manual retry"])(
    "leaves a person's scheduled retry in the queue, whatever its reason: %s",
    async (reason) => {
      for (const failure of [FAILURES.billing, FAILURES.poolNoAccount]) {
        const t = await setup();
        t.start("thr_s");
        await t.fail("thr_s", failure);
        await t.core.retry({
          threadId: "thr_s",
          reason,
          sendAt: t.core.now + 3 * SCAN_INTERVAL_MS,
        });
        const [row] = t.core.queue;
        t.core.now += 3 * SCAN_INTERVAL_MS;
        const checked = t.rechecked();
        await t.core.drain();
        if (t.core.thread("thr_s").status !== "active") await checked;
        await t.scan("thr_s");
        expect(t.core.queue).toEqual(t.core.thread("thr_s").status === "active" ? [] : [row!]);
        await t.core.drain();
        expect(t.core.thread("thr_s").status).toBe("active");
        expect(t.retryCount()).toBe(0);
      }
    },
  );

  it("does not send into a pool that lost its account just before the retry", async () => {
    const t = await setup();
    t.start("thr_m");
    await t.fail("thr_m");
    t.setPool(READY);
    const dto = t.core.dto.bind(t.core);
    t.core.dto = (threadId) => {
      t.setPool(SIGNED_OUT);
      return dto(threadId);
    };
    expect(await t.scan("thr_m")).toBe(WAITING);
    expect(t.retries()).toEqual([]);
  });

  it("does not send a cancelled turn back as an unfinished one", async () => {
    const t = await setup({ unfinishedFollowUp: true });
    t.start("thr_n");
    await t.fail("thr_n");
    await t.cli("cancel", "thr_n");
    await t.notification("thr_n");
    expect(t.core.thread("thr_n").status).toBe("idle");
  });

  it.each(["no retry", "the plugin's retry", "a person's retry"])(
    "does not send a turn refused for a sign-in back as an unfinished one: %s",
    async (after) => {
      const t = await setup({ unfinishedFollowUp: true });
      t.start("thr_u");
      await t.fail("thr_u");
      if (after !== "no retry") {
        if (after === "a person's retry") await t.core.retry({ threadId: "thr_u" });
        else {
          t.setPool(READY);
          await t.scan("thr_u");
          t.setPool(SIGNED_OUT);
        }
        await t.fail("thr_u");
        expect(await t.cli("explain", "thr_u")).toContain("account-wait-used");
      }
      t.setPool(READY);
      await t.reload();
      await t.notification("thr_u");
      expect(t.core.thread("thr_u").status).toBe("idle");
    },
  );

  it("still sends back a continued turn that then lost the network and was superseded", async () => {
    const t = await setup({ unfinishedFollowUp: true });
    t.start("thr_v");
    await t.fail("thr_v");
    t.setPool(READY);
    await t.scan("thr_v");
    await t.fail("thr_v", FAILURES.claudePooler);
    await t.notification("thr_v");
    expect(t.core.thread("thr_v").status).toBe("active");
    expect(JSON.stringify(t.core.lastRequest("thr_v")!.data.input)).toContain("unfinished request");
  });

  it("does nothing more when a person's own retry found the pool signed out", async () => {
    const t = await setup();
    t.start("thr_o");
    await t.fail("thr_o");
    await t.core.retry({ threadId: "thr_o" });
    await t.fail("thr_o");
    expect(await t.cli("explain", "thr_o")).toContain("account-wait-used");
    t.setPool(READY);
    await t.scan("thr_o");
    expect(t.retries()).toEqual([]);
  });

  it("keeps the wait when a read fails before the retry", async () => {
    const t = await setup();
    t.start("thr_p");
    await t.fail("thr_p");
    t.setPool(READY);
    const dto = t.core.dto.bind(t.core);
    t.core.dto = () => {
      throw new Error("read timeout");
    };
    await t.scan("thr_p").catch(() => null);
    t.core.dto = dto;
    await t.reload();
    expect(await t.scan("thr_p")).toBe("resumed: resumed");
    expect(t.retryCount()).toBe(1);
  });

  it.each(["duringList", "duringAvailability"] as const)(
    "keeps the wait of a turn that failed while a scan was running (%s)",
    async (moment) => {
      const t = await setup();
      t.start("thr_r");
      if (moment === "duringList") t.core.completeTurn("thr_r");
      else await t.fail("thr_r");
      t.setPool(READY);
      t[moment](async () => {
        t.core.startTurn("thr_r", { input: [], execution: OPUS_ULTRACODE });
        t.setPool(SIGNED_OUT);
        await t.fail("thr_r");
      });
      await t.scan("thr_r");
      const newer = t.core.lastRequest("thr_r")!.data;
      expect(newer.retryOfRequestId).toBeUndefined();
      await t.reload();
      expect(await t.scan("thr_r")).toBe(WAITING);
      t.setPool(READY);
      expect(await t.scan("thr_r")).toBe("resumed: resumed");
      expect(t.core.lastRequest("thr_r")!.data.retryOfRequestId).toBe(newer.requestId);
    },
  );

  it("continues many waiting threads in small batches", async () => {
    const t = await setup();
    const ids = Array.from({ length: 12 }, (_, i) => `thr_batch_${i}`);
    for (const id of ids) {
      t.start(id);
      await t.fail(id);
    }
    t.setPool(READY);
    const counts: number[] = [];
    for (let i = 0; i < 4; i++) {
      await t.scan(ids[0]!);
      counts.push(t.retries().length);
    }
    expect(counts).toEqual([5, 10, 12, 12]);
    expect(new Set(t.retries().map((args) => (args as { threadId: string }).threadId)).size).toBe(
      12,
    );
  });

  it.each(["no-enabled-account", "reset-unknown", "source-unavailable"] as const)(
    "declines %s as before",
    async (reason) => {
      const t = await setup();
      t.start("thr_k");
      t.setPool({ kind: "unavailable", reason });
      await t.fail("thr_k");
      expect(await t.cli("explain", "thr_k")).toContain(`pool-unavailable (${reason})`);
      t.setPool(READY);
      expect(await t.scan("thr_k")).toBe("skipped: not-transport:rate-limit");
      expect(t.retries()).toEqual([]);
    },
  );

  it("declines as before with recovery turned off", async () => {
    const t = await setup({ transportRecovery: false });
    t.start("thr_l");
    await t.fail("thr_l");
    expect(await t.cli("explain", "thr_l")).toContain("pool-unavailable (authentication)");
    t.setPool(READY);
    await t.scan("thr_l");
    expect(t.retries()).toEqual([]);
  });
});

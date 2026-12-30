import { expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useSessionHarness } from "./helpers/agent-session-9";
import { assistantMessage } from "./helpers/agent-session-setup";
import { COLLECT_DEADLINE_MS, collected } from "./helpers/gc";

const h = useSessionHarness();

it(
	"releases the last agent_end event while the session is idle",
	async () => {
		const { session, agent } = h.create();
		const emitEnd = () => {
			const event = { type: "agent_end" as const, messages: [assistantMessage()] };
			agent.emitExternalEvent(event);
			return new WeakRef(event);
		};
		agent.emitExternalEvent({ type: "agent_start" });
		const ref = emitEnd();
		await session.waitForIdle();

		// The harness keeps the session alive until afterEach, without recording the event.
		expect(await collected(ref, COLLECT_DEADLINE_MS)).toBe(true);
	},
	COLLECT_DEADLINE_MS + 5_000,
);

/**
 * Run state drives the agent registry (Agent Hub status, `wait`). A streaming edit
 * abort schedules its recovery run before the aborted run's `agent_end` maintenance
 * settles; that late settle must not report the recovery run idle.
 */
it("reports the streaming-edit recovery run as running, not idle", async () => {
	const reports: { state: string; streaming: boolean }[] = [];
	let atFirstSettle: { lastReport: string | undefined; streaming: boolean } | undefined;
	let providerCalls = 0;
	const gate = Promise.withResolvers<void>();
	h.defer(() => gate.resolve());
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.path());
	const extensionRunner = await h.extensions(pi => {
		pi.on("agent_end", () => {
			if (atFirstSettle) return;
			atFirstSettle = { lastReport: reports.at(-1)?.state, streaming: session.agent.state.isStreaming };
			gate.resolve();
		});
	}, sessionManager);
	const { session } = h.create({
		mock: {
			provider: "anthropic",
			// The abort lands before the aborted run reaches the provider, so the recovery run makes
			// the only call; holding it keeps the recovery run streaming until the aborted run settled.
			handler: async (_context, options) => {
				providerCalls++;
				const aborted = Promise.withResolvers<void>();
				options?.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				await Promise.race([gate.promise, aborted.promise]);
				return { content: ["recovered"] };
			},
		},
		settings: { "compaction.enabled": false, "edit.streamingAbort": true },
		sessionManager,
		extensionRunner,
	});
	h.defer(session.subscribeRunState(state => reports.push({ state, streaming: session.agent.state.isStreaming })));
	let aborted = false;
	h.defer(
		session.agent.subscribe(event => {
			if (event.type !== "agent_start" || aborted) return;
			aborted = true;
			// A failed final edit preview aborts the run and schedules a recovery continue.
			session.agent.emitExternalEvent({
				type: "tool_stream_update",
				toolCallId: "call-edit",
				toolName: "edit",
				update: { streaming: false, files: [{ path: "a.ts", error: "anchor mismatch" }] },
			});
		}),
	);

	await session.prompt("Edit the file.");
	await session.waitForIdle();

	expect(providerCalls).toBe(1);
	// The aborted run settled while the recovery run was still streaming.
	expect(atFirstSettle).toEqual({ lastReport: "running", streaming: true });
	expect(reports.filter(report => report.state === "idle" && report.streaming)).toEqual([]);
	expect(reports.at(-1)).toEqual({ state: "idle", streaming: false });
});

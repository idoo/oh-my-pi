import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { setImmediate } from "node:timers/promises";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { readColdTransiently } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";
import { makeAssistantMessage } from "./helpers";

const managers: SessionManager[] = [];

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.close();
});

function toolResult(id: string, output: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: output }],
		details: { trace: { history: Array.from({ length: 400 }, (_, seq) => ({ seq, kind: "RunStart" })) } },
		isError: false,
		timestamp: 2,
	};
}

function fileSession(dir: TempDir) {
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	const rootId = manager.appendMessage({ role: "user", content: "run it", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	return { manager, rootId };
}

function sessionWithToolResult(dir: TempDir) {
	const { manager } = fileSession(dir);
	const old = toolResult("old", "x".repeat(20_000));
	const oldId = manager.appendMessage(old);
	convertToLlm([old]);
	return { manager, oldId, ...toolRefs(manager, oldId) };
}

/** A file-backed session whose first tool result falls behind a compaction's kept point. */
function compactedSession(dir: TempDir) {
	const fixture = sessionWithToolResult(dir);
	const { manager } = fixture;
	const keptId = manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCompaction("summary", undefined, keptId, 1000);
	return fixture;
}

function supersededSession(dir: TempDir) {
	const { manager, rootId } = fileSession(dir);
	const compactionItem = { type: "compaction", encrypted_content: "A".repeat(1024 * 1024) };
	const replacementHistory = [compactionItem];
	const preserveData = { openaiRemoteCompaction: { provider: "openai", replacementHistory, compactionItem } };
	manager.appendCompaction("remote", undefined, rootId, 1000, { preserveData });
	const rewindId = manager.appendMessage({ role: "user", content: "between compactions", timestamp: 3 });
	manager.appendCompaction("latest", undefined, rewindId, 2000);
	return { manager, rewindId, preserveRef: new WeakRef(preserveData), historyRef: new WeakRef(replacementHistory) };
}

function toolMessage(manager: SessionManager, id: string) {
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error(`${id} is not a tool result`);
	return entry.message;
}

function detailsOf(manager: SessionManager, id: string): Record<string, unknown> {
	const details = toolMessage(manager, id).details;
	if (!isRecord(details)) throw new Error(`${id} has no tool result details`);
	return details;
}

function toolRefs(manager: SessionManager, id: string) {
	return {
		contentRef: new WeakRef(toolMessage(manager, id).content),
		detailsRef: new WeakRef(detailsOf(manager, id)),
	};
}

function messageJson(manager: SessionManager, id: string): string {
	const entry = manager.getEntry(id);
	if (entry?.type !== "message") throw new Error(`${id} is not a message`);
	return JSON.stringify(entry.message);
}

it(
	"releases a compacted-away tool result from memory while it reads and persists unchanged",
	async () => {
		using dir = TempDir.createSync("omp-cold-history-");
		const original = JSON.stringify(toolResult("old", "x".repeat(20_000)));
		const { manager, oldId, contentRef, detailsRef } = compactedSession(dir);

		expect(await collected(contentRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(detailsRef, COLLECT_DEADLINE_MS)).toBe(true);
		await manager.rewriteEntries();
		expect(messageJson(manager, oldId)).toBe(original);

		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
		managers.push(reopened);
		expect(messageJson(reopened, oldId)).toBe(original);
	},
	2 * COLLECT_DEADLINE_MS + 5_000,
);

it(
	"releases superseded compaction data but restores the full provider history on rewind",
	async () => {
		using dir = TempDir.createSync("omp-cold-compaction-");
		const { manager, rewindId, preserveRef, historyRef } = supersededSession(dir);
		await manager.flush();

		expect(await collected(preserveRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(historyRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(manager.buildSessionContext().messages[0]).toMatchObject({
			role: "compactionSummary",
			summary: "latest",
		});

		manager.branch(rewindId);
		expect(manager.buildSessionContext().messages[0]).toMatchObject({
			role: "compactionSummary",
			summary: "remote",
			providerPayload: {
				type: "openaiResponsesHistory",
				provider: "openai",
				items: [{ type: "compaction", encrypted_content: "A".repeat(1024 * 1024) }],
			},
		});
	},
	2 * COLLECT_DEADLINE_MS + 5_000,
);

it(
	"releases pre-reset tool results without losing history or replaying it after reopen",
	async () => {
		using dir = TempDir.createSync("omp-cold-reset-");
		const { manager, oldId, contentRef, detailsRef } = sessionWithToolResult(dir);
		manager.appendResetBoundary();
		const next = { role: "user", content: "fresh start", timestamp: 3 } as const;
		manager.appendMessage(next);
		await manager.flush();

		expect(await collected(contentRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(detailsRef, COLLECT_DEADLINE_MS)).toBe(true);
		const original = JSON.stringify(toolResult("old", "x".repeat(20_000)));
		expect(manager.buildSessionContext().messages).toEqual([next]);
		expect(messageJson(manager, oldId)).toBe(original);

		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
		managers.push(reopened);
		expect(reopened.buildSessionContext().messages).toEqual([next]);
		// An ordinary history read deliberately keeps the result for in-place edits.
		const refs = readColdTransiently(() => toolRefs(reopened, oldId));
		expect(await collected(refs.contentRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(refs.detailsRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(messageJson(reopened, oldId)).toBe(original);
	},
	4 * COLLECT_DEADLINE_MS + 5_000,
);

it("services an append between cold reads without publishing the replacement early", async () => {
	using dir = TempDir.createSync("omp-cold-rewrite-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	const older = "first history ".repeat(512);
	const later = "later history ".repeat(512);
	const olderId = manager.appendMessage({ role: "user", content: older, timestamp: 1 });
	const laterId = manager.appendMessage({ role: "user", content: later, timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "original kept prompt", timestamp: 3 });
	manager.appendCompaction("summary", undefined, keptId, 1000);
	await manager.flush();

	const file = manager.getSessionFile()!;
	const original = await Bun.file(file).text();
	const first = manager.getEntry(olderId);
	const second = manager.getEntry(laterId);
	const kept = manager.getEntry(keptId);
	if (
		first?.type !== "message" ||
		second?.type !== "message" ||
		kept?.type !== "message" ||
		kept.message.role !== "user"
	) {
		throw new Error("Missing journal messages");
	}
	const readFirst = Object.getOwnPropertyDescriptor(first.message, "content")?.get;
	const readSecond = Object.getOwnPropertyDescriptor(second.message, "content")?.get;
	if (!readFirst || !readSecond) throw new Error("Expected both old messages to be stowed");
	kept.message.content = "edited kept prompt";

	let skew = 0;
	let input: Promise<{ snapshot: string; id: string }> | undefined;
	let inputServiced = false;
	let servicedBeforeSecondRead: boolean | undefined;
	const realNow = performance.now.bind(performance);
	const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + skew);
	try {
		Object.defineProperty(first.message, "content", {
			get() {
				if (!input) {
					// Force one slice boundary regardless of disk speed, then run input on the next turn.
					skew += 1000;
					input = setImmediate().then(() => {
						const id = manager.appendMessage({ role: "user", content: "during rewrite", timestamp: 4 });
						inputServiced = true;
						return { snapshot: fs.readFileSync(file, "utf8"), id };
					});
				}
				return readFirst.call(this);
			},
		});
		Object.defineProperty(second.message, "content", {
			get() {
				servicedBeforeSecondRead ??= inputServiced;
				return readSecond.call(this);
			},
		});
		await manager.rewriteEntries();
	} finally {
		clock.mockRestore();
	}
	if (!input) throw new Error("The rewrite did not read the cold field");
	const { snapshot, id } = await input;
	expect(servicedBeforeSecondRead).toBe(true);
	expect(snapshot.startsWith(original)).toBe(true);
	expect(snapshot).toContain("during rewrite");

	const reopened = await SessionManager.open(file, dir.path());
	managers.push(reopened);
	expect(reopened.getEntries().map(entry => entry.id)).toEqual(manager.getEntries().map(entry => entry.id));
	expect(messageJson(reopened, olderId)).toContain(older);
	expect(messageJson(reopened, laterId)).toContain(later);
	expect(messageJson(reopened, keptId)).toContain("edited kept prompt");
	expect(messageJson(reopened, id)).toContain("during rewrite");
});

it("persists an in-place edit of a compacted-away tool result", async () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const { manager, oldId } = compactedSession(dir);

	detailsOf(manager, oldId).note = "edited";
	await manager.rewriteEntries();

	const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
	managers.push(reopened);
	expect(detailsOf(reopened, oldId)).toMatchObject({ note: "edited" });
});

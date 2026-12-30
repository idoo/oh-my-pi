import { expect, it } from "bun:test";
import { blobId, getBlob, registerBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";

it("frees the oldest image buffer over 16 MiB but keeps its bytes and first MIME until release", async () => {
	const ids = new Set<string>();
	function register(bytes: Uint8Array, mime: string): string {
		const id = registerBlob(bytes, mime);
		ids.add(id);
		return id;
	}

	// Keep the original allocation out of the async frame while waiting for collection.
	function registerOldest() {
		const bytes = new Uint8Array(64 * 1024).fill(0xa5);
		return { id: register(bytes, "image/png"), original: new WeakRef(bytes.buffer) };
	}

	try {
		const { id, original } = registerOldest();
		for (let i = 1; i <= 4; i++) register(new Uint8Array(4 * 1024 * 1024).fill(i), "image/png");
		for (let turn = 0; turn < 5; turn++) {
			// WeakRef pins its target for the current task; fake timers cannot end it.
			await Bun.sleep(0);
			Bun.gc(true);
			if (!original.deref()) break;
		}
		expect(original.deref()).toBeUndefined();

		const bytes = new Uint8Array(64 * 1024).fill(0xa5);
		expect(id).toBe(blobId(bytes));
		expect(register(bytes, "image/jpeg")).toBe(id);
		expect(getBlob(id)).toEqual({ bytes, mime: "image/png" });
		expect(getBlob(id)).toEqual({ bytes, mime: "image/png" });

		releaseBlob(id);
		expect(getBlob(id)).toBeUndefined();
		expect(register(bytes, "image/jpeg")).toBe(id);
		expect(getBlob(id)).toEqual({ bytes, mime: "image/jpeg" });
	} finally {
		for (const id of ids) releaseBlob(id);
	}
});

/**
 * Content-addressed blobs (image bytes) shared by both backends.
 *
 * A program registers bytes once and puts the returned id (the sha256 hex of
 * the bytes, as Tern names blobs) in an `image` node's `blob` prop or an
 * editor decoration. The native backend uploads each blob a terminal does not
 * hold before or alongside the frame that first references it; the terminal
 * backend reads the bytes back by id. Bytes stay until {@link releaseBlob}.
 *
 * A host that keeps blobs on disk installs {@link BlobFiles} ({@link setBlobFiles}):
 * a terminal that reads images from files (kitty `t=f`) is then sent paths
 * instead of the bytes.
 */

import * as fs from "node:fs";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

/** A registered blob. */
export interface BlobEntry {
	readonly bytes: Uint8Array;
	readonly mime: string;
}

/** Files holding blob bytes, for terminals that read images from disk. */
export interface BlobFiles {
	/**
	 * The canonical path (no symlinks) of a regular file holding exactly `bytes`, whose content
	 * address ({@link blobId}) is `id`: an existing one, or one written now. Null when none can be had.
	 */
	file(id: string, bytes: Uint8Array, mime: string): Promise<string | null>;
}

// Map insertion order is LRU order. Evict entire entries, including any renderer's cached base64.
const HOT_LIMIT = 16 * 1024 * 1024;
const hot = new Map<string, BlobEntry>();
let hotBytes = 0;
interface Extent {
	offset: number;
	length: number;
}
interface Spool {
	fd: number;
	end: number;
	free: Extent[];
}
const spilled = new Map<string, Extent & { mime: string }>();
let spool: Spool | undefined;
let files: BlobFiles | null = null;

function openSpool(): Spool {
	using dir = TempDir.createSync("omp-blobs-");
	const file = dir.join("data");
	const fd = fs.openSync(file, "wx+", 0o600);
	try {
		// Never write image data while the file has a name.
		fs.unlinkSync(file);
	} catch (error) {
		fs.closeSync(fd);
		throw error;
	}
	return { fd, end: 0, free: [] };
}

function closeEmptySpool(): void {
	if (!spool || spilled.size) return;
	const { fd } = spool;
	spool = undefined;
	try {
		fs.closeSync(fd);
	} catch {
		// A delayed write error on close cannot affect any live slot.
	}
}

function freeSlot(store: Spool, { offset, length }: Extent): void {
	if (!length) return;
	// Keep holes sorted and coalesced, with no free extent at the tail.
	const { free } = store;
	let index = 0;
	for (const hole of free) {
		if (hole.offset >= offset) break;
		index++;
	}
	const before = free[index - 1];
	const after = free[index];
	const joinsBefore = before && before.offset + before.length === offset;
	if (offset + length === store.end) {
		if (joinsBefore) {
			offset = before.offset;
			free.pop();
		}
		store.end = offset;
		try {
			fs.ftruncateSync(store.fd, offset);
		} catch {
			// The next append still reuses the tail if the filesystem cannot shrink it.
		}
	} else if (joinsBefore) {
		before.length += length;
		if (after && offset + length === after.offset) {
			before.length += after.length;
			free.splice(index, 1);
		}
	} else if (after && offset + length === after.offset) {
		after.offset = offset;
		after.length += length;
	} else {
		free.splice(index, 0, { offset, length });
	}
}

function spill(id: string, { bytes, mime }: BlobEntry): boolean {
	// Rehydrated blobs still have their original slot.
	if (spilled.has(id)) return true;
	try {
		spool ??= openSpool();
		const length = bytes.byteLength;
		const index = spool.free.findIndex(extent => extent.length >= length);
		const hole = spool.free[index];
		const offset = hole?.offset ?? spool.end;
		let written = 0;
		while (written < length) {
			const n = fs.writeSync(spool.fd, bytes, written, length - written, offset + written);
			if (!n) throw new Error("Short blob spool write");
			written += n;
		}
		// Commit only after the full write: a partial write occupies no live space.
		if (!hole) spool.end += length;
		else if (hole.length === length) spool.free.splice(index, 1);
		else {
			hole.offset += length;
			hole.length -= length;
		}
		spilled.set(id, { offset, length, mime });
		return true;
	} catch {
		// No private temp storage or out of space: retain the only copy in memory.
		closeEmptySpool();
		return false;
	}
}

function cacheBlob(id: string, entry: BlobEntry): void {
	// A subarray pins its entire backing allocation.
	const size = entry.bytes.buffer.byteLength;
	if (size > HOT_LIMIT) {
		if (spill(id, entry)) return;
	} else if (hotBytes + size > HOT_LIMIT) {
		for (const [key, oldest] of hot) {
			if (!spill(key, oldest)) {
				// Return a reload to its caller without retaining a second copy.
				if (spilled.has(id)) return;
				break;
			}
			hot.delete(key);
			hotBytes -= oldest.bytes.buffer.byteLength;
			if (hotBytes + size <= HOT_LIMIT) break;
		}
	}
	hot.set(id, entry);
	hotBytes += size;
}

/** The content address of `bytes`: their sha256, hex. */
export function blobId(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Check registration without loading bytes or changing eviction order. */
export function hasBlob(id: string): boolean {
	return hot.has(id) || spilled.has(id);
}

/** Register `bytes` and return their content address. Registering the same bytes again is a no-op. */
export function registerBlob(bytes: Uint8Array, mime: string): string {
	const id = blobId(bytes);
	if (!hasBlob(id)) cacheBlob(id, { bytes, mime });
	return id;
}

/** Install (or with null remove) where blob bytes live as files. */
export function setBlobFiles(next: BlobFiles | null): void {
	files = next;
}

/** The installed {@link BlobFiles}, if any. */
export function blobFiles(): BlobFiles | null {
	return files;
}

/** The bytes registered under `id`, if any. */
export function getBlob(id: string): BlobEntry | undefined {
	const cached = hot.get(id);
	if (cached) {
		hot.delete(id);
		hot.set(id, cached);
		return cached;
	}
	const slot = spilled.get(id);
	if (!slot || !spool) return undefined;
	const bytes = new Uint8Array(slot.length);
	try {
		let read = 0;
		while (read < slot.length) {
			const n = fs.readSync(spool.fd, bytes, read, slot.length - read, slot.offset + read);
			if (!n) throw new Error("Unexpected end of blob spool");
			read += n;
		}
	} catch {
		releaseBlob(id);
		return undefined;
	}
	const entry = { bytes, mime: slot.mime };
	cacheBlob(id, entry);
	return entry;
}

/** Forget the bytes of `id` (a terminal that loses the blob can no longer get it back). */
export function releaseBlob(id: string): void {
	const cached = hot.get(id);
	if (cached) {
		hot.delete(id);
		hotBytes -= cached.bytes.buffer.byteLength;
	}
	const slot = spilled.get(id);
	if (!slot || !spool) return;
	spilled.delete(id);
	if (spilled.size) freeSlot(spool, slot);
	else closeEmptySpool();
}

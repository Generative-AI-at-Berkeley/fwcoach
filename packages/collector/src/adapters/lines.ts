import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

export interface LineChunk {
  lines: string[];
  /** Byte offset just past the last complete line. The next read starts here. */
  end: number;
  /**
   * Lines longer than the line limit, skipped before `lines`. Their bytes are
   * never decoded, so a huge record cannot build an oversized string.
   */
  oversized: number;
}

/** Bytes read per step. Keeps memory flat however far behind a transcript is. */
export const CHUNK_BYTES = 1 << 20;

// A Claude Code record is a few KB. V8 cannot build a string past about
// 512 MiB, so anything near that is not a record we could parse anyway.
const MAX_LINE_BYTES = 64 << 20;

/**
 * Complete lines from `offset` to the last newline, in chunks of about
 * `chunkBytes`. Claude Code appends one record per line, so a last line
 * without a newline is a write in progress. It is left for the next pass
 * instead of being parsed half written.
 *
 * Only bytes up to a newline are decoded. Splitting on 0x0a is safe for UTF-8,
 * since no multi-byte sequence contains it, so a character cut by a chunk
 * boundary is always decoded whole.
 *
 * Opened read only. Node takes no lock, so Claude Code keeps appending while
 * we read.
 */
export async function* readCompleteLines(
  path: string,
  offset: number,
  chunkBytes: number = CHUNK_BYTES,
  maxLineBytes: number = MAX_LINE_BYTES,
): AsyncGenerator<LineChunk> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    let pos = offset;
    let end = offset;
    // Pieces of a line whose newline has not been read yet. They are joined
    // once, at the newline, so a long line is not copied again on every read.
    let held: Buffer[] = [];
    let heldBytes = 0;
    let skipping = false;
    let oversized = 0;
    while (pos < size) {
      // A fresh buffer per read, because `held` may still point into the last one.
      const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, size - pos));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, pos);
      if (bytesRead === 0) break;
      let piece = buffer.subarray(0, bytesRead);
      pos += bytesRead;

      if (skipping) {
        const newline = piece.indexOf(0x0a);
        if (newline < 0) continue;
        skipping = false;
        oversized += 1;
        end = pos - bytesRead + newline + 1;
        piece = piece.subarray(newline + 1);
      }

      const last = piece.lastIndexOf(0x0a);
      if (last >= 0) {
        const complete = Buffer.concat([...held, piece.subarray(0, last)]);
        end += heldBytes + last + 1;
        yield { lines: complete.toString('utf8').split('\n'), end, oversized };
        oversized = 0;
        held = [];
        heldBytes = 0;
        piece = piece.subarray(last + 1);
      }
      if (piece.length > 0) {
        held.push(piece);
        heldBytes += piece.length;
      }
      if (heldBytes > maxLineBytes) {
        skipping = true;
        held = [];
        heldBytes = 0;
      }
    }
    if (oversized > 0) yield { lines: [], end, oversized };
  } finally {
    await handle.close();
  }
}

// Enough to cover the first record, which carries a uuid and a timestamp.
const FINGERPRINT_BYTES = 4096;

/**
 * Hash of the first `min(4096, consumed)` bytes. A transcript only grows by
 * appending, so these bytes never change while it is the same file. An older
 * copy restored over it is a prefix, which is shorter. A same size or bigger
 * file with a different start is a different file.
 */
export async function fingerprint(path: string, consumed: number): Promise<string> {
  const length = Math.min(FINGERPRINT_BYTES, consumed);
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex').slice(0, 16);
  } finally {
    await handle.close();
  }
}

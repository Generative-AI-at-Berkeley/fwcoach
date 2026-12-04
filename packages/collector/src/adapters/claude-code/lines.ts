import { open } from 'node:fs/promises';

export interface LineChunk {
  lines: string[];
  /** Byte offset just past the last complete line. The next read starts here. */
  end: number;
}

/**
 * Complete lines from `offset` to the last newline. Claude Code appends one
 * record per line, so a last line without a newline is a write in progress.
 * It is left for the next pass instead of being parsed half written.
 *
 * Opened read only. Node takes no lock, so Claude Code keeps appending while
 * we read.
 */
export async function readCompleteLines(path: string, offset: number): Promise<LineChunk> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    if (size <= offset) return { lines: [], end: offset };
    const buffer = Buffer.alloc(size - offset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    const last = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (last < 0) return { lines: [], end: offset };
    // Splitting on 0x0a is safe for UTF-8: no multi-byte sequence contains it.
    return { lines: buffer.subarray(0, last).toString('utf8').split('\n'), end: offset + last + 1 };
  } finally {
    await handle.close();
  }
}

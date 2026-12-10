/**
 * Node flags the collector runs with, in the soak and chaos tests. The launch
 * agent wrapper (packaging/launch-agent.sh) must pass the same ones, as arguments to node:
 * NODE_OPTIONS refuses some of them. RSS after passes of 6000 events:
 *
 * --jitless             interpreter only. Without it RSS is 20 MB higher:
 *                       compiled code and the optimizing compilers' working
 *                       memory, which a pass is too short to repay. No
 *                       WebAssembly, so no fetch (src/upload/post.ts).
 * --optimize-for-size   keeps the V8 heap near its live size. Without it RSS
 *                       is 134 MB after one pass and 229 MB after eight.
 * --no-memory-reducer   V8's memory reducer otherwise wakes an idle collector
 *                       every 5 s, forever, without collecting anything.
 * --expose-gc           so the daemon can do the reducer's job itself at the
 *                       end of each pass (src/daemon.ts), 8 MB lower between
 *                       passes.
 */
export const COLLECTOR_FLAGS = [
  '--jitless',
  '--optimize-for-size',
  '--no-memory-reducer',
  '--expose-gc',
];

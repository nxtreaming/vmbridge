const perWorker = 400;
let next = Math.floor(Math.random() * perWorker);

/**
 * A port nothing listens on now. The system hands out ports from 32768 up, so one of those could go to another test file
 * before it is used. These are below, and each worker of `bun test --parallel` has its own.
 */
export function freePort() {
  const first = 20_000 + Number(process.env.BUN_TEST_WORKER_ID ?? 0) * perWorker;
  for (let tries = 0; tries < perWorker; tries++) {
    const port = first + (next++ % perWorker);
    try {
      void Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response() }).stop(true);
      return port;
    } catch {}
  }
  throw new Error("Every port of this test worker is in use.");
}

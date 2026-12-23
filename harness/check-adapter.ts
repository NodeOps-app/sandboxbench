// Tries every method of an adapter on a real sandbox: node harness/check-adapter.ts <provider>
import { loadAdapter } from "./adapters/index.ts";
import { type Handle, Unsupported } from "./adapters/types.ts";
import { logger, sleep } from "./lib.ts";
import { withSandbox } from "./sandbox.ts";

const p = await loadAdapter(process.argv[2]);
let failed = 0;
const check = (what: string, ok: boolean, saw: unknown = "") => {
  if (!ok) failed++;
  console.log(ok ? "ok    " : "FAILED", what, saw);
};
let busy: { h: Handle; from: Date; to: Date } | undefined;
const text = (b: Uint8Array | null) => b && Buffer.from(b).toString();

const { api } = await withSandbox(p, "check", logger(p.name), async ({ h }) => {
  const home = (await p.exec(h, "echo $HOME", 30)).stdout.trim();
  const r = await p.exec(h, "echo hi; echo err >&2; exit 3", 30);
  check("exec returns stdout, stderr and the exit code", r.stdout === "hi\n" && r.stderr === "err\n" && r.exitCode === 3, r);
  console.log((await p.exec(h, "nproc; grep MemTotal /proc/meminfo; id -un; . /etc/os-release; echo $PRETTY_NAME; uname -r", 30)).stdout);

  const data = new Uint8Array(3_000_000).map((_, i) => (i * 7919) >> 3);
  await p.writeFile(h, `${home}/bin.dat`, data, 0o755);
  const back = await p.readFile(h, `${home}/bin.dat`);
  check("a 3 MB file comes back the same", !!back && Buffer.compare(back, data) === 0, back?.length);
  const mode = (await p.exec(h, `stat -c %a ${home}/bin.dat`, 30)).stdout.trim();
  check("writeFile sets the mode", mode === "755", mode);
  check("a missing file reads as null", (await p.readFile(h, `${home}/nope`)) === null);

  await p.spawnDetached(h, `echo "it's $$" > ${home}/d1; sleep 4; echo done > ${home}/d2`);
  check("spawnDetached returns at once", (await p.readFile(h, `${home}/d2`)) === null);
  await sleep(7000);
  check("and the command carries on", text(await p.readFile(h, `${home}/d2`)) === "done\n");
  console.log("status", await p.status(h));

  if (p.usage) {
    const from = new Date();
    await p.exec(h, "timeout 20 sh -c 'while :; do :; done'", 60);
    busy = { h: { ...h }, from, to: new Date() };
  }

  if (p.sleepNow) {
    await p.exec(h, "echo x > /dev/shm/m", 30);
    await p.sleepNow(h);
    console.log("status", await p.status(h));
    check("sleepNow keeps memory", (await p.exec(h, "cat /dev/shm/m", 60)).stdout === "x\n");
  }
  try {
    await p.stop(h);
    console.log("status", await p.status(h));
    await p.resume(h);
    check("stop keeps the disk", (await p.exec(h, `cat ${home}/d2`, 60)).stdout === "done\n");
  } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    console.log("skipped stop and resume:", e.message);
  }
});
check("destroy", api.delete_ms !== null, `${api.delete_ms} ms`);
if (busy) {
  console.log("waiting for the billed usage, up to 7 min");
  const { h, from, to } = busy;
  let u;
  for (let i = 0; i < 14 && !((u = await p.usage!(h, from, to))?.cpu_s); i++) await sleep(30_000);
  check("usage counts a CPU that was busy for 20 s", !!u && u.cpu_s > 15 && u.memory_gb_s > 0, u);
}
console.log(failed ? `${failed} failed` : "all passed");
process.exitCode = failed ? 1 : 0;

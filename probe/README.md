# probe

A static Linux binary that runs inside a sandbox and measures its hardware. It
writes one JSON report to stdout, or to the file given with `-out`.

```sh
sh build.sh                       # dist/probe-linux-amd64 and -arm64
probe -quick                      # about a minute, to try it out
probe -out report.json            # everything, about 5 minutes
probe -sections cpu -cpu-seconds 600
```

`probe -help` lists the flags. Start it in the background and wait for the file,
because some providers drop long connections.

| Section | What it measures |
| --- | --- |
| `one_core` | JSON parsing, compression, sorting and text search on one core |
| `cpu` | Lost time, stalls and steadiness with every core busy |
| `spawn` | Starting `sh -c true` |
| `memory` | Copy speed, and how much memory a process can fill before it is killed |
| `disk` | Reads and writes, random I/O, fsync and small files, in `$HOME` because `/tmp` is often memory |
| `network` | Download and upload speed, and response times of npm, PyPI, GitHub and Docker Hub |

`machine` is always in the report: CPU, memory, kernel, kind of virtualisation,
and whether there is root, Docker and `/dev/kvm`.

## Lost CPU time

`/proc/stat` only reports steal on some virtual machines, so the probe measures
it. One thread per CPU does small units of work and reads the clock after each.
A gap longer than a unit is time the thread did not run.

- `lost_pct` is all of that time.
- `lost_to_host_pct` leaves out the time the sandbox's own kernel ran something
  else, which `/proc/self/task/*/schedstat` tells. What is left went to the host.
- `steadiness` is the slowest seconds (p5) divided by the median second.

Timer interrupts count as lost time too, so differences below about 0.1% mean
nothing.

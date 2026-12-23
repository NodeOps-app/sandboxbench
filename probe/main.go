//go:build linux

// probe measures a sandbox's hardware from the inside and writes a JSON report.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const probeVersion = "1.0.0"

type Report struct {
	ProbeVersion string         `json:"probe_version"`
	Seconds      float64        `json:"seconds"`
	Machine      Machine        `json:"machine"`
	OneCore      *OneCoreResult `json:"one_core,omitempty"`
	CPU          *CPUResult     `json:"cpu,omitempty"`
	SpawnMs      *Dist          `json:"spawn_ms,omitempty"`
	Memory       *MemResult     `json:"memory,omitempty"`
	Disk         *DiskResult    `json:"disk,omitempty"`
	Network      *NetResult     `json:"network,omitempty"`
	Errors       []string       `json:"errors,omitempty"`
}

func runSpawn(n int) Dist {
	var xs []float64
	for i := 0; i < n; i++ {
		t := time.Now()
		if err := exec.Command("/bin/sh", "-c", "true").Run(); err != nil {
			continue
		}
		xs = append(xs, float64(time.Since(t).Microseconds())/1e3)
	}
	return dist(xs)
}

func main() {
	if len(os.Args) > 2 && os.Args[1] == "memfill" {
		memfillMain(os.Args[2:])
		return
	}

	sections := flag.String("sections", "one_core,cpu,spawn,memory,disk,network", "what to run, comma-separated")
	quick := flag.Bool("quick", false, "a short run (~70 s) to try it out; not for results")
	out := flag.String("out", "", "write the report here instead of stdout")
	dir := flag.String("dir", "", "where the disk is tested (default: $HOME/.sandboxbench-probe)")
	threads := flag.Int("threads", 0, "CPU threads (default: usable CPUs)")
	rounds := flag.Int("rounds", 40, "rounds of the one_core work")
	oneSec := flag.Int("one-thread-seconds", 10, "length of the one-thread CPU test")
	allSec := flag.Int("cpu-seconds", 120, "length of the all-thread CPU test")
	diskMB := flag.Int("disk-mb", 1024, "size of the file read and written")
	randSec := flag.Int("disk-random-seconds", 5, "length of each random I/O and fsync test")
	smallFiles := flag.Int("small-files", 20000, "files in the small-file test")
	fillPct := flag.Int("memory-fill-pct", 85, "percent of memory to fill (0 = skip)")
	spawnN := flag.Int("spawns", 200, "processes to start")
	flag.Parse()

	if *quick {
		set := map[string]bool{}
		flag.Visit(func(f *flag.Flag) { set[f.Name] = true })
		def := func(name string, p *int, v int) {
			if !set[name] {
				*p = v
			}
		}
		def("cpu-seconds", allSec, 30)
		def("one-thread-seconds", oneSec, 5)
		def("disk-mb", diskMB, 256)
		def("disk-random-seconds", randSec, 2)
		def("small-files", smallFiles, 5000)
		def("spawns", spawnN, 50)
		def("memory-fill-pct", fillPct, 50)
	}
	if *dir == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			home = "/var/tmp"
		}
		*dir = filepath.Join(home, ".sandboxbench-probe")
	}

	logf := func(f string, a ...any) {
		fmt.Fprintf(os.Stderr, "[%s] %s\n", time.Now().Format("15:04:05"), fmt.Sprintf(f, a...))
	}
	want := map[string]bool{}
	for _, s := range strings.Split(*sections, ",") {
		want[strings.TrimSpace(s)] = true
	}

	rep := Report{ProbeVersion: probeVersion}
	start := time.Now()
	guard := func(name string, fn func()) {
		defer func() {
			if r := recover(); r != nil {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: panic: %v", name, r))
			}
		}()
		fn()
	}

	logf("machine: looking around")
	m := readMachine()
	rep.Machine = m
	n := *threads
	if n <= 0 {
		n = m.CPUsUsable
		// Stop at the quota, or we measure our own throttling (Daytona: 48 visible, 2 allowed).
		if q := int(math.Ceil(m.CPUQuota)); q > 0 && q < n {
			n = q
		}
	}
	if want["one_core"] {
		guard("one_core", func() { r := runOneCore(*rounds, logf); rep.OneCore = &r })
	}
	if want["cpu"] {
		guard("cpu", func() { r := runCPU(m, n, *oneSec, *allSec, logf); rep.CPU = &r })
	}
	if want["spawn"] {
		logf("spawn: %d × sh -c true", *spawnN)
		guard("spawn", func() { r := runSpawn(*spawnN); rep.SpawnMs = &r })
	}
	if want["memory"] {
		guard("memory", func() { r := runMem(m, n, *fillPct, logf); rep.Memory = &r })
	}
	if want["disk"] {
		guard("disk", func() {
			r := runDisk(*dir, *diskMB, time.Duration(*randSec)*time.Second, *smallFiles, logf)
			rep.Disk = &r
		})
	}
	if want["network"] {
		guard("network", func() { r := runNet(*quick, logf); rep.Network = &r })
	}
	rep.Seconds = r1(time.Since(start).Seconds())

	data, _ := json.MarshalIndent(rep, "", "  ")
	if *out != "" {
		if err := os.WriteFile(*out, data, 0o644); err != nil {
			fmt.Fprintln(os.Stderr, "write:", err)
			os.Exit(1)
		}
	} else {
		os.Stdout.Write(append(data, '\n'))
	}
}

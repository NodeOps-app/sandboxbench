//go:build linux

package main

import (
	"crypto/sha256"
	"fmt"
	"math/rand"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// One unit is SHA-256 over 16 KiB (~5-50 µs), short enough to notice stalls between units.
const unitBytes = 16 * 1024

type CPUResult struct {
	Threads    int     `json:"threads"`
	Seconds    int     `json:"seconds"`
	OneThread  float64 `json:"units_per_s_one_thread"`
	AllThreads float64 `json:"units_per_s_all_threads"`
	// 1 = every vCPU is a full core.
	Scaling float64 `json:"scaling"`
	// p5 / p50 of units per second.
	Steadiness float64 `json:"steadiness"`
	// Last fifth over the first. Below 1 = it slows down.
	Trend float64 `json:"trend"`

	// Ready to run but didn't: gaps over 20 µs. Includes some timer noise.
	LostPct          float64 `json:"lost_pct"`
	LostInSandboxPct float64 `json:"lost_in_sandbox_pct"`
	LostToHostPct    float64 `json:"lost_to_host_pct"`
	Stalls           Stalls  `json:"stalls"`

	// From the kernel. null where it doesn't say.
	StealPct     *float64 `json:"steal_pct"`
	ThrottledPct *float64 `json:"throttled_pct"`
}

// Gaps over 200 µs.
type Stalls struct {
	LostPct      float64          `json:"lost_pct"`
	WorstMs      float64          `json:"worst_ms"`
	Count        map[string]int64 `json:"count"`
	PerSecondPct []float64        `json:"per_second_pct"`
}

const stallThresholdNs = 200_000

var stallBucketNames = []string{"0.2-1ms", "1-5ms", "5-20ms", "20-100ms", "100ms+"}
var stallBucketEdges = []int64{1e6, 5e6, 20e6, 100e6}

type worker struct {
	units                    []uint32
	stallNs                  []int64
	maxStall                 int64
	buckets                  [5]int64
	samples                  []int64
	fineNs                   int64
	run0, wait0, run1, wait1 int64
	sink                     byte
}

var startTime time.Time

const fineExtraNs = 20_000

func readSchedstat(tid int) (run, wait int64) {
	fs := strings.Fields(readStr(fmt.Sprintf("/proc/self/task/%d/schedstat", tid)))
	if len(fs) >= 2 {
		run, _ = strconv.ParseInt(fs[0], 10, 64)
		wait, _ = strconv.ParseInt(fs[1], 10, 64)
	}
	return
}

func (w *worker) run(buf []byte, seconds int, typicalNs, thresholdNs int64, ready, done *sync.WaitGroup, start <-chan struct{}) {
	defer done.Done()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	tid := syscall.Gettid()
	w.run0, w.wait0 = readSchedstat(tid)
	ready.Done()
	<-start

	limit := int64(seconds) * 1e9
	last := int64(time.Since(startTime))
	var h [32]byte
	for {
		h = sha256.Sum256(buf)
		now := int64(time.Since(startTime))
		if now >= limit {
			break
		}
		gap := now - last
		last = now
		sec := now / 1e9
		w.units[sec]++
		if len(w.samples) < cap(w.samples) {
			w.samples = append(w.samples, gap)
		}
		if thresholdNs > 0 && gap > typicalNs+fineExtraNs {
			w.fineNs += gap - typicalNs
		}
		if thresholdNs > 0 && gap > thresholdNs {
			st := gap - typicalNs
			w.stallNs[sec] += st
			if st > w.maxStall {
				w.maxStall = st
			}
			b := 0
			for b < len(stallBucketEdges) && st >= stallBucketEdges[b] {
				b++
			}
			w.buckets[b]++
		}
	}
	w.sink = h[0]
	w.run1, w.wait1 = readSchedstat(tid)
}

func runPhase(threads, seconds int, typicalNs, thresholdNs int64, sampleCap int) []*worker {
	buf := make([]byte, unitBytes)
	rand.New(rand.NewSource(1)).Read(buf)
	ws := make([]*worker, threads)
	var ready, done sync.WaitGroup
	start := make(chan struct{})
	for i := range ws {
		ws[i] = &worker{
			units:   make([]uint32, seconds+1),
			stallNs: make([]int64, seconds+1),
			samples: make([]int64, 0, sampleCap),
		}
		ready.Add(1)
		done.Add(1)
		go ws[i].run(buf, seconds, typicalNs, thresholdNs, &ready, &done, start)
	}
	ready.Wait()
	startTime = time.Now()
	close(start)
	done.Wait()
	return ws
}

func perSecondTotals(ws []*worker, seconds int) []float64 {
	out := make([]float64, seconds)
	for s := 0; s < seconds; s++ {
		for _, w := range ws {
			out[s] += float64(w.units[s])
		}
	}
	return out
}

type procStat struct{ total, steal uint64 }

func readProcStat() (procStat, bool) {
	line, _, _ := strings.Cut(readStr("/proc/stat"), "\n")
	fs := strings.Fields(line)
	if len(fs) < 9 || fs[0] != "cpu" {
		return procStat{}, false
	}
	var p procStat
	for i := 1; i < len(fs) && i <= 8; i++ {
		v, _ := strconv.ParseUint(fs[i], 10, 64)
		p.total += v
		if i == 8 {
			p.steal = v
		}
	}
	return p, true
}

func runCPU(m Machine, threads, oneSec, allSec int, log func(string, ...any)) CPUResult {
	res := CPUResult{Threads: threads, Seconds: allSec}

	oldGC := debug.SetGCPercent(-1) // no GC pauses
	defer debug.SetGCPercent(oldGC)
	oldProcs := runtime.GOMAXPROCS(threads + 1) // a spare, so no worker is preempted
	defer runtime.GOMAXPROCS(oldProcs)

	log("cpu: 1 thread for %ds", oneSec)
	ws := runPhase(1, oneSec, 0, 0, 500000)
	gaps := make([]float64, len(ws[0].samples))
	for i, g := range ws[0].samples {
		gaps[i] = float64(g)
	}
	typical := median(gaps)
	res.OneThread = r1(median(afterFirst(perSecondTotals(ws, oneSec))))

	log("cpu: %d threads for %ds (a unit takes %.1fµs)", threads, allSec, typical/1e3)
	p0, statOK := readProcStat()
	periods0, throttled0, _, throttleOK := throttleStats(m.cpuStatDir)
	ws = runPhase(threads, allSec, int64(typical), int64(typical)+stallThresholdNs, 0)
	p1, _ := readProcStat()
	periods1, throttled1, _, _ := throttleStats(m.cpuStatDir)

	steady := afterFirst(perSecondTotals(ws, allSec))
	res.AllThreads = r1(median(steady))
	res.Scaling = r3(safeDiv(median(steady), res.OneThread*float64(threads)))
	res.Steadiness = r3(safeDiv(percentile(steady, 5), median(steady)))
	if fifth := max(1, len(steady)/5); len(steady) >= 2 {
		res.Trend = r3(safeDiv(median(steady[len(steady)-fifth:]), median(steady[:fifth])))
	}

	res.Stalls.Count = map[string]int64{}
	perSecond := make([]float64, allSec)
	var stalled, lost, waited, worst int64
	for _, w := range ws {
		lost += w.fineNs
		waited += w.wait1 - w.wait0
		worst = max(worst, w.maxStall)
		for i, n := range w.buckets {
			res.Stalls.Count[stallBucketNames[i]] += n
		}
		for s := range perSecond {
			stalled += w.stallNs[s]
			perSecond[s] += 100 * float64(w.stallNs[s]) / (float64(threads) * 1e9)
		}
	}
	pct := func(ns int64) float64 { return r3(100 * float64(ns) / (float64(threads) * float64(allSec) * 1e9)) }
	res.LostPct = pct(lost)
	res.LostInSandboxPct = pct(waited)
	res.LostToHostPct = pct(max(0, lost-waited))
	res.Stalls.LostPct = pct(stalled)
	res.Stalls.WorstMs = r2(float64(worst) / 1e6)
	res.Stalls.PerSecondPct = roundAll(perSecond, 2)

	if statOK && p1.total > p0.total && m.Virtualization != "gvisor" && m.Virtualization != "container" {
		steal := r3(100 * float64(p1.steal-p0.steal) / float64(p1.total-p0.total))
		res.StealPct = &steal
	}
	if throttleOK && periods1 > periods0 {
		throttled := r2(100 * float64(throttled1-throttled0) / float64(periods1-periods0))
		res.ThrottledPct = &throttled
	}
	return res
}

// The first second is dropped: threads are still starting.
func afterFirst(xs []float64) []float64 {
	if len(xs) > 1 {
		return xs[1:]
	}
	return xs
}

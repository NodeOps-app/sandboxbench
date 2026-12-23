//go:build linux

package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type MemResult struct {
	CopyGBs1T  float64 `json:"copy_gb_s_one_thread"`
	CopyGBsAll float64 `json:"copy_gb_s_all_threads"`
	Fill       MemFill `json:"fill"`
}

type MemFill struct {
	LimitBytes   int64   `json:"limit_bytes"` // RAM or cgroup limit, whichever is less
	TargetPct    int     `json:"target_pct"`
	ReachedBytes int64   `json:"reached_bytes"`
	Outcome      string  `json:"outcome"`
	Seconds      float64 `json:"seconds"`
	FirstGBs     float64 `json:"first_gb_s"`
	SlowestGBs   float64 `json:"slowest_gb_s"` // swapping, or a host short of memory
}

func copyBW(threads int, perThread int, dur time.Duration) float64 {
	var wg sync.WaitGroup
	var mu sync.Mutex
	var bytes float64
	for i := 0; i < threads; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			src := make([]byte, perThread)
			dst := make([]byte, perThread)
			for j := range src {
				src[j] = byte(j)
			}
			copy(dst, src)
			var n float64
			t := time.Now()
			for time.Since(t) < dur {
				copy(dst, src)
				n += 2 * float64(perThread)
			}
			mu.Lock()
			bytes += n
			mu.Unlock()
		}()
	}
	wg.Wait()
	return bytes / dur.Seconds() / 1e9
}

// A child process, so an OOM kill takes it and not the probe.
func memfillMain(args []string) {
	// First choice for the OOM killer.
	os.WriteFile("/proc/self/oom_score_adj", []byte("1000"), 0)
	target, _ := strconv.ParseInt(args[0], 10, 64)
	const chunk = 256 << 20
	var done int64
	var keep [][]byte
	for done < target {
		sz := int64(chunk)
		if target-done < sz {
			sz = target - done
		}
		t := time.Now()
		b, err := syscall.Mmap(-1, 0, int(sz), syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_ANON|syscall.MAP_PRIVATE)
		if err != nil {
			fmt.Printf("err %v\n", err)
			os.Exit(2)
		}
		for i := 0; i < len(b); i += 4096 {
			b[i] = 1
		}
		done += sz
		keep = append(keep, b)
		fmt.Printf("%d %d\n", done, time.Since(t).Nanoseconds())
	}
	fmt.Println("done")
	_ = keep
}

func runMem(m Machine, threads int, fillPct int, log func(string, ...any)) MemResult {
	var res MemResult
	limit := m.MemoryBytes
	if m.MemoryLimitBytes > 0 && m.MemoryLimitBytes < limit {
		limit = m.MemoryLimitBytes
	}
	per := 128 << 20
	if limit > 0 && int64(per*2*threads) > limit/4 {
		per = int(limit / 4 / int64(2*threads))
	}
	log("memory: copy bandwidth (1 thread, then %d)", threads)
	// At most a quarter of RAM, so a small sandbox isn't killed.
	one := 256 << 20
	if limit > 0 && int64(2*one) > limit/4 {
		one = int(limit / 8)
	}
	res.CopyGBs1T = r2(copyBW(1, one, 3*time.Second))
	res.CopyGBsAll = r2(copyBW(threads, per, 3*time.Second))
	// Free the copy buffers before the fill.
	runtime.GC()
	debug.FreeOSMemory()

	f := &res.Fill
	f.LimitBytes, f.TargetPct = limit, fillPct
	if fillPct <= 0 || limit == 0 {
		f.Outcome = "skipped"
		return res
	}
	log("memory: allocate and touch %d%% of %.2f GiB in a child process", fillPct, float64(limit)/(1<<30))
	self, _ := os.Executable()
	ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, self, "memfill", strconv.FormatInt(limit*int64(fillPct)/100, 10))
	out, _ := cmd.StdoutPipe()
	start := time.Now()
	if err := cmd.Start(); err != nil {
		f.Outcome = "error: " + err.Error()
		return res
	}
	var prev int64
	completed := false
	sc := bufio.NewScanner(out)
	for sc.Scan() {
		line := sc.Text()
		if line == "done" {
			completed = true
			continue
		}
		fs := strings.Fields(line)
		if len(fs) == 2 {
			n, _ := strconv.ParseInt(fs[0], 10, 64)
			ns, _ := strconv.ParseFloat(fs[1], 64)
			rate := r2(safeDiv(float64(n-prev), ns))
			if prev == 0 {
				f.FirstGBs, f.SlowestGBs = rate, rate
			}
			f.SlowestGBs = min(f.SlowestGBs, rate)
			prev = n
			f.ReachedBytes = n
		}
	}
	err := cmd.Wait()
	f.Seconds = r2(time.Since(start).Seconds())
	var ee *exec.ExitError
	switch {
	case ctx.Err() != nil:
		f.Outcome = "timeout (likely swapping)"
	case err == nil && completed:
		f.Outcome = "ok"
	case errors.As(err, &ee) && ee.ProcessState.Sys().(syscall.WaitStatus).Signal() == syscall.SIGKILL:
		f.Outcome = "oom-killed"
	default:
		f.Outcome = fmt.Sprintf("error: %v", err)
	}
	return res
}

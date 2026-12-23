//go:build linux

package main

import (
	"bufio"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type Machine struct {
	OS             string  `json:"os"`
	Kernel         string  `json:"kernel"`
	Arch           string  `json:"arch"`
	Virtualization string  `json:"virtualization"`
	CPU            CPU     `json:"cpu"`
	CPUsVisible    int     `json:"cpus_visible"`
	CPUsUsable     int     `json:"cpus_usable"`
	CPUQuota       float64 `json:"cpu_quota"`

	MemoryBytes      int64 `json:"memory_bytes"`
	MemoryLimitBytes int64 `json:"memory_limit_bytes"`
	SwapBytes        int64 `json:"swap_bytes"`

	DiskType   string  `json:"disk_type"`
	DiskGB     float64 `json:"disk_gb"`
	DiskFreeGB float64 `json:"disk_free_gb"`

	CgroupVersion int     `json:"cgroup_version"`
	Clocksource   string  `json:"clocksource"`
	UptimeS       float64 `json:"uptime_s"`

	Root          bool   `json:"root"`
	Sudo          bool   `json:"sudo"`
	Docker        bool   `json:"docker"`
	DockerVersion string `json:"docker_version,omitempty"`
	KVM           bool   `json:"kvm"`
	Systemd       bool   `json:"systemd"`

	cpuStatDir string
}

func readStr(p string) string {
	b, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func exists(p string) bool { _, err := os.Stat(p); return err == nil }

func meminfo() map[string]int64 {
	out := map[string]int64{}
	f, err := os.Open("/proc/meminfo")
	if err != nil {
		return out
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fs := strings.Fields(sc.Text())
		if len(fs) < 2 {
			continue
		}
		v, _ := strconv.ParseInt(fs[1], 10, 64)
		out[strings.TrimSuffix(fs[0], ":")] = v * 1024
	}
	return out
}

func cgroupDirs() (ver int, cpuDirs, memDirs []string) {
	data := readStr("/proc/self/cgroup")
	for _, line := range strings.Split(data, "\n") {
		parts := strings.SplitN(line, ":", 3)
		if len(parts) != 3 {
			continue
		}
		if parts[0] == "0" && parts[1] == "" {
			ver = 2
			p := parts[2]
			// a limit can sit on a parent
			for {
				d := filepath.Join("/sys/fs/cgroup", p)
				cpuDirs = append(cpuDirs, d)
				memDirs = append(memDirs, d)
				if p == "/" || p == "." || p == "" {
					break
				}
				p = filepath.Dir(p)
			}
			return
		}
		ctrls := strings.Split(parts[1], ",")
		for _, c := range ctrls {
			if c == "cpu" {
				ver = 1
				cpuDirs = append(cpuDirs,
					filepath.Join("/sys/fs/cgroup", parts[1], parts[2]),
					filepath.Join("/sys/fs/cgroup/cpu", parts[2]),
					filepath.Join("/sys/fs/cgroup", parts[1]),
					"/sys/fs/cgroup/cpu")
			}
			if c == "memory" {
				ver = 1
				memDirs = append(memDirs,
					filepath.Join("/sys/fs/cgroup/memory", parts[2]),
					"/sys/fs/cgroup/memory")
			}
		}
	}
	return
}

func cpuQuota(ver int, dirs []string) (cores float64, statDir string) {
	best := 0.0
	for _, d := range dirs {
		var q float64
		if ver == 2 {
			fs := strings.Fields(readStr(filepath.Join(d, "cpu.max")))
			if len(fs) == 2 && fs[0] != "max" {
				a, _ := strconv.ParseFloat(fs[0], 64)
				b, _ := strconv.ParseFloat(fs[1], 64)
				q = safeDiv(a, b)
			}
		} else {
			a, _ := strconv.ParseFloat(readStr(filepath.Join(d, "cpu.cfs_quota_us")), 64)
			b, _ := strconv.ParseFloat(readStr(filepath.Join(d, "cpu.cfs_period_us")), 64)
			if a > 0 {
				q = safeDiv(a, b)
			}
		}
		if statDir == "" && exists(filepath.Join(d, "cpu.stat")) {
			statDir = d
		}
		if q > 0 && (best == 0 || q < best) {
			best = q
			statDir = d
		}
	}
	return best, statDir
}

func memLimit(ver int, dirs []string) int64 {
	var best int64
	for _, d := range dirs {
		var s string
		if ver == 2 {
			s = readStr(filepath.Join(d, "memory.max"))
		} else {
			s = readStr(filepath.Join(d, "memory.limit_in_bytes"))
		}
		v, err := strconv.ParseInt(s, 10, 64)
		if err != nil || v <= 0 || v >= 1<<60 {
			continue
		}
		if best == 0 || v < best {
			best = v
		}
	}
	return best
}

// periods, throttled periods, throttled µs
func throttleStats(dir string) (periods, throttled, throttledUs int64, ok bool) {
	if dir == "" {
		return
	}
	data := readStr(filepath.Join(dir, "cpu.stat"))
	if data == "" {
		return
	}
	for _, line := range strings.Split(data, "\n") {
		fs := strings.Fields(line)
		if len(fs) != 2 {
			continue
		}
		v, _ := strconv.ParseInt(fs[1], 10, 64)
		switch fs[0] {
		case "nr_periods":
			periods = v
		case "nr_throttled":
			throttled = v
			ok = true
		case "throttled_usec":
			throttledUs = v
		case "throttled_time":
			throttledUs = v / 1000
		}
	}
	return
}

func mountType(path string) string {
	data := readStr("/proc/mounts")
	best, typ := -1, ""
	for _, line := range strings.Split(data, "\n") {
		fs := strings.Fields(line)
		if len(fs) < 3 {
			continue
		}
		mp := fs[1]
		if (path == mp || strings.HasPrefix(path, strings.TrimSuffix(mp, "/")+"/") || mp == "/") && len(mp) > best {
			best, typ = len(mp), fs[2]
		}
	}
	return typ
}

func runQuiet(timeout time.Duration, name string, args ...string) (string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	return strings.TrimSpace(string(out)), err == nil
}

func readMachine() Machine {
	m := Machine{Arch: runtime.GOARCH, Kernel: readStr("/proc/sys/kernel/osrelease"), CPUsUsable: runtime.NumCPU()}
	for _, line := range strings.Split(readStr("/etc/os-release"), "\n") {
		if name, ok := strings.CutPrefix(line, "PRETTY_NAME="); ok {
			m.OS = strings.Trim(name, `"`)
		}
	}
	cpuinfo := readStr("/proc/cpuinfo")
	for _, line := range strings.Split(cpuinfo, "\n") {
		if k, _, ok := strings.Cut(line, ":"); ok && strings.TrimSpace(k) == "processor" {
			m.CPUsVisible++
		}
	}
	m.CPU = identifyCPU(cpuinfo)

	mi := meminfo()
	m.MemoryBytes, m.SwapBytes = mi["MemTotal"], mi["SwapTotal"]
	ver, cpuDirs, memDirs := cgroupDirs()
	m.CgroupVersion = ver
	m.CPUQuota, m.cpuStatDir = cpuQuota(ver, cpuDirs)
	m.MemoryLimitBytes = memLimit(ver, memDirs)

	switch {
	case strings.Contains(readStr("/proc/version"), "4.4.0 #1 SMP Sun Jan 10 15:06:54 PST 2016"): // gVisor
		m.Virtualization = "gvisor"
	case exists("/.dockerenv") || exists("/run/.containerenv"):
		m.Virtualization = "container"
	case strings.Contains(cpuinfo, " hypervisor") || readStr("/sys/class/dmi/id/product_name") != "":
		m.Virtualization = "vm"
	default:
		m.Virtualization = "unknown"
	}

	m.Root = os.Geteuid() == 0
	_, m.Sudo = runQuiet(5*time.Second, "sudo", "-n", "true")
	if _, err := exec.LookPath("docker"); err == nil {
		info := []string{"docker", "info", "--format", "{{.ServerVersion}}"}
		for _, cmd := range [][]string{info, append([]string{"sudo", "-n"}, info...)} {
			if out, ok := runQuiet(10*time.Second, cmd[0], cmd[1:]...); ok && out != "" {
				m.Docker, m.DockerVersion = true, out
				break
			}
		}
	}
	if f, err := os.OpenFile("/dev/kvm", os.O_RDWR, 0); err == nil {
		m.KVM = true
		f.Close()
	}
	m.Systemd = exists("/run/systemd/system")

	m.DiskType = mountType("/")
	var st syscall.Statfs_t
	if syscall.Statfs("/", &st) == nil {
		m.DiskGB = r2(float64(st.Blocks) * float64(st.Bsize) / 1e9)
		m.DiskFreeGB = r2(float64(st.Bavail) * float64(st.Bsize) / 1e9)
	}
	if fs := strings.Fields(readStr("/proc/uptime")); len(fs) > 0 {
		m.UptimeS, _ = strconv.ParseFloat(fs[0], 64)
	}
	m.Clocksource = readStr("/sys/devices/system/clocksource/clocksource0/current_clocksource")
	return m
}

//go:build linux

package main

import (
	"fmt"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Hypervisors often hide the brand, so this also has the family, model and measured clock.
type CPU struct {
	Name       string   `json:"name"`
	Brand      string   `json:"brand"`
	Generic    bool     `json:"brand_generic"`
	Vendor     string   `json:"vendor"`
	Family     int      `json:"family"`
	Model      int      `json:"model"`
	Stepping   int      `json:"stepping"`
	Part       string   `json:"part,omitempty"`
	Microcode  string   `json:"microcode,omitempty"`
	Uarch      string   `json:"uarch,omitempty"`
	Codename   string   `json:"codename,omitempty"`
	Line       string   `json:"line,omitempty"`
	Hypervisor string   `json:"hypervisor,omitempty"`
	L2KB       int      `json:"l2_kb,omitempty"`
	L3KB       int      `json:"l3_kb,omitempty"`
	Features   []string `json:"features"`
	// 0 where it can't be measured (not x86).
	MeasuredGHz float64 `json:"measured_ghz"`
	ReportedMHz float64 `json:"reported_mhz,omitempty"` // often the TSC rate in a VM
}

var cpuFeatures = []string{"avx2", "avx512f", "avx512_bf16", "avx512_vp2intersect", "avx_vnni", "amx_tile", "sha_ni", "vaes", "vpclmulqdq", "sve", "sve2"}

var genericBrand = regexp.MustCompile(`(?i)^(amd epyc( processor)?|intel xeon processor.*|common kvm processor|qemu virtual cpu.*|intel core processor.*|amd epyc-(rome|milan|genoa).*)$`)

func identifyCPU(cpuinfo string) CPU {
	var c CPU
	var flags string
	for _, line := range strings.Split(cpuinfo, "\n") {
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		k, v = strings.TrimSpace(k), strings.TrimSpace(v)
		if k == "processor" && c.Vendor != "" {
			break
		}
		switch k {
		case "vendor_id", "CPU implementer":
			c.Vendor = v
		case "model name":
			c.Brand = v
		case "cpu family":
			c.Family, _ = strconv.Atoi(v)
		case "model":
			c.Model, _ = strconv.Atoi(v)
		case "stepping":
			c.Stepping, _ = strconv.Atoi(v)
		case "CPU part":
			c.Part = v
		case "microcode":
			c.Microcode = v
		case "cpu MHz":
			c.ReportedMHz, _ = strconv.ParseFloat(v, 64)
		case "flags", "Features":
			flags = " " + v + " "
		}
	}
	if b := cpuidBrand(); b != "" {
		c.Brand = b
	}
	if v := cpuidVendor(); v != "" {
		c.Vendor = v
	}
	c.Hypervisor = cpuidHypervisor()
	for _, f := range cpuFeatures {
		if strings.Contains(flags, " "+f+" ") {
			c.Features = append(c.Features, f)
		}
	}
	c.L2KB = cacheKB(2)
	c.L3KB = cacheKB(3)
	c.Uarch, c.Codename, c.Line = generation(c)
	c.Generic = c.Brand == "" || genericBrand.MatchString(c.Brand)
	c.MeasuredGHz = measureGHz()

	switch {
	case !c.Generic:
		c.Name = c.Brand
		if c.Codename != "" {
			c.Name += fmt.Sprintf(" (%s, %s)", c.Codename, c.Uarch)
		}
	case c.Line != "":
		c.Name = fmt.Sprintf("%s (%s, %s)", c.Line, c.Codename, c.Uarch)
	case c.Brand != "":
		c.Name = c.Brand
	default:
		c.Name = runtime.GOARCH
	}
	return c
}

// From AMD's PPRs, Intel's SDM and Arm's MIDR part numbers.
func generation(c CPU) (uarch, codename, line string) {
	f, m := c.Family, c.Model
	switch c.Vendor {
	case "AuthenticAMD":
		switch {
		case f == 0x17 && (m == 0x01 || m == 0x08):
			return "Zen", "Naples", "AMD EPYC 7001"
		case f == 0x17 && m == 0x31:
			return "Zen 2", "Rome", "AMD EPYC 7002"
		case f == 0x17 && m == 0x71:
			return "Zen 2", "Matisse", "AMD Ryzen 3000"
		case f == 0x19 && m <= 0x0f:
			return "Zen 3", "Milan", "AMD EPYC 7003"
		case f == 0x19 && m >= 0x10 && m <= 0x1f:
			return "Zen 4", "Genoa", "AMD EPYC 9004"
		case f == 0x19 && m >= 0x20 && m <= 0x2f:
			return "Zen 3", "Vermeer", "AMD Ryzen 5000"
		case f == 0x19 && m >= 0x60 && m <= 0x6f:
			return "Zen 4", "Raphael", "AMD Ryzen 7000 / EPYC 4004"
		case f == 0x19 && m >= 0xa0 && m <= 0xaf:
			return "Zen 4c", "Bergamo/Siena", "AMD EPYC 97x4/8004"
		case f == 0x1a && m <= 0x0f:
			return "Zen 5", "Turin", "AMD EPYC 9005"
		case f == 0x1a && m >= 0x10 && m <= 0x1f:
			return "Zen 5c", "Turin Dense", "AMD EPYC 9005"
		case f == 0x1a && m >= 0x40 && m <= 0x4f:
			return "Zen 5", "Granite Ridge", "AMD Ryzen 9000 / EPYC 4005"
		}
	case "GenuineIntel":
		if f != 6 {
			return
		}
		switch m {
		case 0x3f:
			return "Haswell", "Haswell-EP", "Intel Xeon E5 v3"
		case 0x4f:
			return "Broadwell", "Broadwell-EP", "Intel Xeon E5 v4"
		case 0x55:
			switch {
			case c.Stepping >= 10:
				return "Cooper Lake", "Cooper Lake", "Intel Xeon Scalable, 3rd gen"
			case c.Stepping >= 5:
				return "Cascade Lake", "Cascade Lake", "Intel Xeon Scalable, 2nd gen"
			default:
				return "Skylake", "Skylake-SP", "Intel Xeon Scalable, 1st gen"
			}
		case 0x6a, 0x6c:
			return "Sunny Cove", "Ice Lake-SP", "Intel Xeon Scalable, 3rd gen"
		case 0x8f:
			return "Golden Cove", "Sapphire Rapids", "Intel Xeon Scalable, 4th gen"
		case 0xcf:
			return "Raptor Cove", "Emerald Rapids", "Intel Xeon Scalable, 5th gen"
		case 0xad:
			return "Redwood Cove", "Granite Rapids", "Intel Xeon 6 (P-cores)"
		case 0xaf:
			return "Crestmont", "Sierra Forest", "Intel Xeon 6 (E-cores)"
		}
	case "0x41": // Arm: Graviton, Axion, Altra, Grace
		switch c.Part {
		case "0xd0c":
			return "Neoverse N1", "Neoverse N1", "Arm Neoverse N1 (Graviton2, Ampere Altra)"
		case "0xd40":
			return "Neoverse V1", "Neoverse V1", "Arm Neoverse V1 (Graviton3)"
		case "0xd49":
			return "Neoverse N2", "Neoverse N2", "Arm Neoverse N2"
		case "0xd4f":
			return "Neoverse V2", "Neoverse V2", "Arm Neoverse V2 (Graviton4, Axion, Grace)"
		}
	}
	return
}

func cacheKB(level int) int {
	for i := 0; i < 8; i++ {
		dir := fmt.Sprintf("/sys/devices/system/cpu/cpu0/cache/index%d/", i)
		if readStr(dir+"level") != strconv.Itoa(level) {
			continue
		}
		t := readStr(dir + "type")
		if t != "Unified" && t != "Data" {
			continue
		}
		s := readStr(dir + "size")
		mult := 1
		switch {
		case strings.HasSuffix(s, "K"):
			s = strings.TrimSuffix(s, "K")
		case strings.HasSuffix(s, "M"):
			s, mult = strings.TrimSuffix(s, "M"), 1024
		}
		if n, err := strconv.Atoi(s); err == nil {
			return n * mult
		}
	}
	return 0
}

func measureGHz() float64 {
	if !haveAddChain {
		return 0
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	const iters = 2_000_000
	addChain(iters)
	var rates []float64
	for i := 0; i < 15; i++ {
		t := time.Now()
		addChain(iters)
		rates = append(rates, float64(iters*32)/float64(time.Since(t).Nanoseconds()))
	}
	sort.Float64s(rates)
	// The second best, to drop an outlier.
	return float64(int(rates[len(rates)-2]*100+0.5)) / 100
}

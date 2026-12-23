//go:build amd64

package main

import (
	"encoding/binary"
	"strings"
)

func cpuid(leaf, sub uint32) (a, b, c, d uint32)
func addChain(n uint64)

const haveAddChain = true

func le(regs ...uint32) string {
	buf := make([]byte, 4*len(regs))
	for i, r := range regs {
		binary.LittleEndian.PutUint32(buf[4*i:], r)
	}
	return strings.TrimRight(string(buf), "\x00 ")
}

func cpuidVendor() string {
	_, b, c, d := cpuid(0, 0)
	return le(b, d, c)
}

func cpuidBrand() string {
	if max, _, _, _ := cpuid(0x80000000, 0); max < 0x80000004 {
		return ""
	}
	var s string
	for leaf := uint32(0x80000002); leaf <= 0x80000004; leaf++ {
		a, b, c, d := cpuid(leaf, 0)
		s += le(a, b, c, d)
	}
	return strings.TrimSpace(strings.Trim(s, "\x00"))
}

// Leaf 0x40000000, e.g. "KVMKVMKVM". Empty on bare metal.
func cpuidHypervisor() string {
	if _, _, c, _ := cpuid(1, 0); c&(1<<31) == 0 {
		return ""
	}
	_, b, c, d := cpuid(0x40000000, 0)
	return le(b, c, d)
}

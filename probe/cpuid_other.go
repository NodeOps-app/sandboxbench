//go:build !amd64

package main

const haveAddChain = false

func addChain(n uint64)       {}
func cpuidVendor() string     { return "" }
func cpuidBrand() string      { return "" }
func cpuidHypervisor() string { return "" }

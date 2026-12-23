//go:build linux

package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"math/rand"
	"net"
	"net/http"
	"net/http/httptrace"
	"os/exec"
	"strings"
	"time"
)

const userAgent = "sandboxbench-probe/" + probeVersion

type NetResult struct {
	Location   string          `json:"location,omitempty"` // airport code
	Country    string          `json:"country,omitempty"`
	IPv6       bool            `json:"ipv6"`
	Resolver   string          `json:"resolver"`
	DNSMs      map[string]Dist `json:"dns_ms"`
	Registries []HTTPTiming    `json:"registries"`
	Download   []Throughput    `json:"download"`
	Upload     []Throughput    `json:"upload"`
	Errors     []string        `json:"errors,omitempty"`
}

type HTTPTiming struct {
	Name      string `json:"name"`
	URL       string `json:"url"`
	DNSMs     Dist   `json:"dns_ms"`
	ConnectMs Dist   `json:"connect_ms"`
	TLSMs     Dist   `json:"tls_ms"`
	TTFBMs    Dist   `json:"first_byte_ms"`
	Errors    int    `json:"errors"`
}

type Throughput struct {
	Name    string  `json:"name"`
	URL     string  `json:"url"`
	Bytes   int64   `json:"bytes"`
	Seconds float64 `json:"seconds"`
	Mbps    float64 `json:"mbps"`
	Error   string  `json:"error,omitempty"`
}

func freshClient(timeout time.Duration) (*http.Client, *http.Transport) {
	tr := &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		DisableKeepAlives:   true,
		ForceAttemptHTTP2:   true,
		TLSHandshakeTimeout: 10 * time.Second,
	}
	return &http.Client{Transport: tr, Timeout: timeout}, tr
}

func timedGet(url string) (dns, conn, tlsD, ttfb time.Duration, err error) {
	var t0, dS, dD, cS, cD, tS, tD, fb time.Time
	trace := &httptrace.ClientTrace{
		DNSStart: func(httptrace.DNSStartInfo) { dS = time.Now() },
		DNSDone:  func(httptrace.DNSDoneInfo) { dD = time.Now() },
		ConnectStart: func(_, _ string) {
			if cS.IsZero() {
				cS = time.Now()
			}
		},
		ConnectDone:          func(_, _ string, _ error) { cD = time.Now() },
		TLSHandshakeStart:    func() { tS = time.Now() },
		TLSHandshakeDone:     func(tls.ConnectionState, error) { tD = time.Now() },
		GotFirstResponseByte: func() { fb = time.Now() },
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(httptrace.WithClientTrace(ctx, trace), "GET", url, nil)
	req.Header.Set("User-Agent", userAgent)
	client, tr := freshClient(20 * time.Second)
	defer tr.CloseIdleConnections()
	t0 = time.Now()
	resp, err := client.Do(req)
	if err != nil {
		return
	}
	io.CopyN(io.Discard, resp.Body, 64<<10)
	resp.Body.Close()
	sub := func(a, b time.Time) time.Duration {
		if a.IsZero() || b.IsZero() {
			return 0
		}
		return b.Sub(a)
	}
	return sub(dS, dD), sub(cS, cD), sub(tS, tD), sub(t0, fb), nil
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1e3 }

func download(name, url string, limit time.Duration) Throughput {
	t := Throughput{Name: name, URL: url}
	client, tr := freshClient(limit + 15*time.Second)
	defer tr.CloseIdleConnections()
	req, _ := http.NewRequest("GET", url, nil)
	req.Header.Set("User-Agent", userAgent)
	resp, err := client.Do(req)
	if err != nil {
		t.Error = err.Error()
		return t
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Error = resp.Status
		return t
	}
	start := time.Now()
	buf := make([]byte, 256<<10)
	for time.Since(start) < limit {
		n, err := resp.Body.Read(buf)
		t.Bytes += int64(n)
		if err != nil {
			if err != io.EOF {
				t.Error = err.Error()
			}
			break
		}
	}
	t.Seconds = r2(time.Since(start).Seconds())
	t.Mbps = r1(safeDiv(float64(t.Bytes)*8/1e6, time.Since(start).Seconds()))
	return t
}

func upload(name, url string, size int) Throughput {
	t := Throughput{Name: name, URL: url, Bytes: int64(size)}
	body := make([]byte, size)
	rand.New(rand.NewSource(3)).Read(body)
	client, tr := freshClient(120 * time.Second)
	defer tr.CloseIdleConnections()
	req, _ := http.NewRequest("POST", url, bytes.NewReader(body))
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Content-Type", "application/octet-stream")
	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		t.Error = err.Error()
		return t
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if resp.StatusCode >= 300 {
		t.Error = resp.Status
	}
	t.Seconds = r2(time.Since(start).Seconds())
	t.Mbps = r1(safeDiv(float64(size)*8/1e6, time.Since(start).Seconds()))
	return t
}

func runNet(quick bool, log func(string, ...any)) NetResult {
	res := NetResult{DNSMs: map[string]Dist{}}
	for _, line := range strings.Split(readStr("/etc/resolv.conf"), "\n") {
		if strings.HasPrefix(line, "nameserver") {
			res.Resolver = strings.TrimSpace(strings.TrimPrefix(line, "nameserver"))
			break
		}
	}

	log("network: where are we")
	if client, tr := freshClient(10 * time.Second); true {
		if resp, err := client.Get("https://www.cloudflare.com/cdn-cgi/trace"); err == nil {
			b, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			for _, l := range strings.Split(string(b), "\n") {
				switch k, v, _ := strings.Cut(l, "="); k {
				case "colo":
					res.Location = v
				case "loc":
					res.Country = v
				}
			}
		} else {
			res.Errors = append(res.Errors, "trace: "+err.Error())
		}
		tr.CloseIdleConnections()
	}
	if out, err := exec.Command("sh", "-c", "ip -6 route show default 2>/dev/null | head -1").Output(); err == nil {
		res.IPv6 = len(bytes.TrimSpace(out)) > 0
	}

	log("network: DNS")
	r := &net.Resolver{PreferGo: true}
	for _, h := range []string{"registry.npmjs.org", "pypi.org", "github.com", "registry-1.docker.io"} {
		var xs []float64
		for i := 0; i < 5; i++ {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			t := time.Now()
			_, err := r.LookupHost(ctx, h)
			cancel()
			if err != nil {
				res.Errors = append(res.Errors, fmt.Sprintf("dns %s: %v", h, err))
				continue
			}
			xs = append(xs, ms(time.Since(t)))
		}
		res.DNSMs[h] = dist(xs)
	}

	log("network: HTTPS latency to package registries")
	targets := [][2]string{
		{"npm", "https://registry.npmjs.org/react/latest"},
		{"pypi", "https://pypi.org/simple/requests/"},
		{"github", "https://github.com/robots.txt"},
		{"dockerhub", "https://registry-1.docker.io/v2/"},
	}
	reps := 5
	if quick {
		reps = 3
	}
	for _, tg := range targets {
		h := HTTPTiming{Name: tg[0], URL: tg[1]}
		var d, c, s, f []float64
		for i := 0; i < reps; i++ {
			dd, cc, ss, ff, err := timedGet(tg[1])
			if err != nil {
				h.Errors++
				continue
			}
			d, c, s, f = append(d, ms(dd)), append(c, ms(cc)), append(s, ms(ss)), append(f, ms(ff))
		}
		h.DNSMs, h.ConnectMs, h.TLSMs, h.TTFBMs = dist(d), dist(c), dist(s), dist(f)
		res.Registries = append(res.Registries, h)
	}

	dl, ul := 75_000_000, 25<<20 // the server refuses more than ~75 MB
	if quick {
		dl, ul = 25<<20, 10<<20
	}
	log("network: download / upload throughput")
	res.Download = append(res.Download, download("cloudflare", fmt.Sprintf("https://speed.cloudflare.com/__down?bytes=%d", dl), 30*time.Second))
	if !quick {
		res.Download = append(res.Download, download("github-release", "https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/ripgrep-14.1.1-x86_64-unknown-linux-musl.tar.gz", 30*time.Second))
		res.Download = append(res.Download, download("go-toolchain", "https://dl.google.com/go/go1.24.5.linux-amd64.tar.gz", 30*time.Second))
	}
	res.Upload = append(res.Upload, upload("cloudflare", "https://speed.cloudflare.com/__up", ul))
	return res
}

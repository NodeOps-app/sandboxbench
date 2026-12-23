//go:build linux

package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"
)

// SHA-256 says little about everyday code, so this parses, compresses, sorts and searches.
type OneCoreResult struct {
	Rounds   int                `json:"rounds"`
	RoundMs  float64            `json:"round_ms"`
	FastMs   float64            `json:"round_ms_min"`
	SlowMs   float64            `json:"round_ms_max"`
	PartsMs  map[string]float64 `json:"parts_ms"`
	Checksum uint64             `json:"checksum"`
}

type workItem struct {
	ID      int               `json:"id"`
	Name    string            `json:"name"`
	Path    string            `json:"path"`
	Tags    []string          `json:"tags"`
	Size    float64           `json:"size"`
	Enabled bool              `json:"enabled"`
	Deps    map[string]string `json:"deps"`
}

func workInput() (doc []byte, text []byte, words []string) {
	rng := rand.New(rand.NewSource(42))
	syll := []string{"con", "text", "ren", "der", "mod", "ule", "pack", "age", "in", "dex", "ob", "ject", "str", "ing", "val", "ue", "re", "act", "ive", "comp"}
	word := func() string {
		var b strings.Builder
		for i := 2 + rng.Intn(3); i > 0; i-- {
			b.WriteString(syll[rng.Intn(len(syll))])
		}
		return b.String()
	}
	items := make([]workItem, 6000)
	for i := range items {
		it := workItem{ID: i, Name: word(), Path: "packages/" + word() + "/src/" + word() + ".ts", Size: float64(rng.Intn(1e6)) / 7, Enabled: rng.Intn(2) == 0, Deps: map[string]string{}}
		for k := rng.Intn(5); k > 0; k-- {
			it.Tags = append(it.Tags, word())
			it.Deps[word()] = fmt.Sprintf("^%d.%d.%d", rng.Intn(20), rng.Intn(20), rng.Intn(20))
		}
		items[i] = it
	}
	doc, _ = json.Marshal(items)
	var b bytes.Buffer
	for b.Len() < 1<<20 {
		fmt.Fprintf(&b, "export const %s = %s(%s, %d)\n", word(), word(), word(), rng.Intn(1000))
	}
	text = b.Bytes()
	words = make([]string, 60000)
	for i := range words {
		words[i] = word() + word()
	}
	return
}

func runOneCore(rounds int, log func(string, ...any)) OneCoreResult {
	res := OneCoreResult{Rounds: rounds, PartsMs: map[string]float64{}}
	doc, text, words := workInput()
	re := regexp.MustCompile(`const (\w+) = (\w*)\((re\w+), (\d+)\)`)
	// One core, garbage collector included.
	old := runtime.GOMAXPROCS(1)
	defer runtime.GOMAXPROCS(old)

	log("one_core: %d rounds of parse, compress, sort and search on one core", rounds)
	var sum uint64
	parts := []struct {
		name string
		fn   func()
	}{
		{"parse", func() {
			var v []workItem
			if err := json.Unmarshal(doc, &v); err != nil {
				panic(err)
			}
			out, _ := json.Marshal(v)
			sum += uint64(len(out))
		}},
		{"compress", func() {
			var z bytes.Buffer
			w, _ := gzip.NewWriterLevel(&z, 6)
			w.Write(text)
			w.Close()
			sum += uint64(z.Len())
			r, _ := gzip.NewReader(&z)
			n, _ := io.Copy(io.Discard, r)
			sum += uint64(n)
		}},
		{"sort", func() {
			c := append([]string(nil), words...)
			sort.Strings(c)
			count := map[string]int{}
			for _, s := range c {
				count[s]++
			}
			sum += uint64(len(count)) + uint64(len(c[len(c)/2]))
		}},
		{"search", func() { sum += uint64(len(re.FindAllSubmatch(text, -1))) }},
	}
	var total []float64
	per := map[string][]float64{}
	for i := -2; i < rounds; i++ {
		sum = 0
		all := 0.0
		for _, p := range parts {
			t := time.Now()
			p.fn()
			ms := float64(time.Since(t).Nanoseconds()) / 1e6
			all += ms
			if i >= 0 {
				per[p.name] = append(per[p.name], ms)
			}
		}
		if i >= 0 {
			total = append(total, all)
		}
	}
	for k, v := range per {
		res.PartsMs[k] = r2(median(v))
	}
	res.RoundMs = r2(median(total))
	res.FastMs = r2(percentile(total, 0))
	res.SlowMs = r2(percentile(total, 100))
	res.Checksum = sum
	return res
}

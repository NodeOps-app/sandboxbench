//go:build linux

package main

import (
	"errors"
	"fmt"
	"io/fs"
	"math/rand"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

type DiskResult struct {
	Dir         string  `json:"-"`
	FSType      string  `json:"type"`
	ODirect     bool    `json:"direct"` // false = the page cache may help reads
	FileMB      int     `json:"file_mb"`
	SeqWriteMBs float64 `json:"write_mb_s"`
	SeqReadMBs  float64 `json:"read_mb_s"`

	RandReadQD1   LatIOPS    `json:"random_read"`
	RandWriteQD1  LatIOPS    `json:"random_write"`
	RandReadQD16  float64    `json:"random_read_qd16_iops"`
	RandWriteQD16 float64    `json:"random_write_qd16_iops"`
	Fsync         Dist       `json:"fsync_us"` // append 4 KiB, then fdatasync
	SmallFiles    SmallFiles `json:"small_files"`
	Errors        []string   `json:"errors,omitempty"`
}

type LatIOPS struct {
	IOPS  float64 `json:"iops"`
	LatUs Dist    `json:"us"`
}

type SmallFiles struct {
	Files      int     `json:"files"`
	CreateMs   float64 `json:"create_ms"`
	SyncMs     float64 `json:"sync_ms"`
	StatWalkMs float64 `json:"stat_ms"`
	DeleteMs   float64 `json:"delete_ms"`
}

// O_DIRECT needs page-aligned memory.
func alignedBuf(n int) []byte {
	b, err := syscall.Mmap(-1, 0, n, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_ANON|syscall.MAP_PRIVATE)
	if err != nil {
		return make([]byte, n)
	}
	return b
}

func openMaybeDirect(path string, flags int, direct bool) (int, bool, error) {
	if direct {
		fd, err := syscall.Open(path, flags|syscall.O_DIRECT|syscall.O_CLOEXEC, 0o644)
		if err == nil {
			return fd, true, nil
		}
		if !errors.Is(err, syscall.EINVAL) {
			return -1, false, err
		}
	}
	fd, err := syscall.Open(path, flags|syscall.O_CLOEXEC, 0o644)
	return fd, false, err
}

func dropCache(fd int) {
	syscall.Syscall6(syscall.SYS_FADVISE64, uintptr(fd), 0, 0, 4 /* POSIX_FADV_DONTNEED */, 0, 0)
}

func randIO(path string, write bool, qd int, blocks int64, dur time.Duration, direct bool, collectLat bool) (ops int64, lats []float64, err error) {
	var mu sync.Mutex
	var wg sync.WaitGroup
	var firstErr error
	flags := syscall.O_RDONLY
	if write {
		flags = syscall.O_WRONLY
	}
	deadline := time.Now().Add(dur)
	start := time.Now()
	for q := 0; q < qd; q++ {
		wg.Add(1)
		go func(seed int64) {
			defer wg.Done()
			fd, _, e := openMaybeDirect(path, flags, direct)
			if e != nil {
				mu.Lock()
				firstErr = e
				mu.Unlock()
				return
			}
			defer syscall.Close(fd)
			if !direct {
				dropCache(fd)
			}
			buf := alignedBuf(4096)
			rng := rand.New(rand.NewSource(seed))
			rng.Read(buf)
			var n int64
			local := make([]float64, 0, 1<<16)
			for time.Now().Before(deadline) {
				off := rng.Int63n(blocks) * 4096
				t := time.Now()
				var e error
				if write {
					_, e = syscall.Pwrite(fd, buf, off)
				} else {
					_, e = syscall.Pread(fd, buf, off)
				}
				if e != nil {
					mu.Lock()
					firstErr = e
					mu.Unlock()
					return
				}
				if collectLat && len(local) < cap(local) {
					local = append(local, float64(time.Since(t).Nanoseconds())/1e3)
				}
				n++
			}
			mu.Lock()
			ops += n
			lats = append(lats, local...)
			mu.Unlock()
		}(int64(q + 1))
	}
	wg.Wait()
	el := time.Since(start).Seconds()
	return int64(float64(ops) / el), lats, firstErr
}

func runDisk(dir string, fileMB int, randDur time.Duration, smallFiles int, log func(string, ...any)) DiskResult {
	res := DiskResult{Dir: dir, FSType: mountType(dir), FileMB: fileMB}
	errf := func(f string, a ...any) { res.Errors = append(res.Errors, fmt.Sprintf(f, a...)) }
	if err := os.MkdirAll(dir, 0o755); err != nil {
		errf("mkdir: %v", err)
		return res
	}
	defer os.RemoveAll(dir)

	var st syscall.Statfs_t
	if syscall.Statfs(dir, &st) == nil {
		freeMB := int(float64(st.Bavail) * float64(st.Bsize) / (1 << 20))
		if fileMB*2 > freeMB {
			fileMB = freeMB / 4
			res.FileMB = fileMB
			errf("low free space: shrank test file to %d MB", fileMB)
		}
	}
	if fileMB < 16 {
		errf("not enough free space")
		return res
	}

	log("disk: sequential write %d MB in %s (%s)", fileMB, dir, res.FSType)
	path := filepath.Join(dir, "seq.bin")
	block := 1 << 20
	buf := alignedBuf(block)
	rand.New(rand.NewSource(7)).Read(buf) // random, so it can't be compressed
	fd, direct, err := openMaybeDirect(path, syscall.O_CREAT|syscall.O_WRONLY|syscall.O_TRUNC, true)
	if err != nil {
		errf("open seq: %v", err)
		return res
	}
	res.ODirect = direct
	t := time.Now()
	for i := 0; i < fileMB; i++ {
		if _, err := syscall.Write(fd, buf); err != nil {
			errf("seq write: %v", err)
			break
		}
	}
	syscall.Fdatasync(fd)
	res.SeqWriteMBs = r1(float64(fileMB) / time.Since(t).Seconds())
	if !direct {
		dropCache(fd)
	}
	syscall.Close(fd)

	log("disk: sequential read")
	fd, _, err = openMaybeDirect(path, syscall.O_RDONLY, direct)
	if err == nil {
		if !direct {
			dropCache(fd)
		}
		t = time.Now()
		var n int
		for {
			k, err := syscall.Read(fd, buf)
			if k <= 0 || err != nil {
				break
			}
			n += k
		}
		res.SeqReadMBs = r1(float64(n) / (1 << 20) / time.Since(t).Seconds())
		syscall.Close(fd)
	}

	blocks := int64(fileMB) * (1 << 20) / 4096
	log("disk: 4k random read/write, QD1 and QD16, %s each", randDur)
	if iops, lats, err := randIO(path, false, 1, blocks, randDur, direct, true); err == nil {
		res.RandReadQD1 = LatIOPS{IOPS: float64(iops), LatUs: dist(lats)}
	} else {
		errf("rand read qd1: %v", err)
	}
	if iops, _, err := randIO(path, false, 16, blocks, randDur, direct, false); err == nil {
		res.RandReadQD16 = float64(iops)
	} else {
		errf("rand read qd16: %v", err)
	}
	if iops, lats, err := randIO(path, true, 1, blocks, randDur, direct, true); err == nil {
		res.RandWriteQD1 = LatIOPS{IOPS: float64(iops), LatUs: dist(lats)}
	} else {
		errf("rand write qd1: %v", err)
	}
	if iops, _, err := randIO(path, true, 16, blocks, randDur, direct, false); err == nil {
		res.RandWriteQD16 = float64(iops)
	} else {
		errf("rand write qd16: %v", err)
	}
	os.Remove(path)

	log("disk: append+fdatasync latency")
	fpath := filepath.Join(dir, "fsync.bin")
	if fd, err := syscall.Open(fpath, syscall.O_CREAT|syscall.O_WRONLY|syscall.O_APPEND|syscall.O_CLOEXEC, 0o644); err == nil {
		small := buf[:4096]
		var lats []float64
		deadline := time.Now().Add(randDur)
		for time.Now().Before(deadline) && len(lats) < 20000 {
			t := time.Now()
			if _, err := syscall.Write(fd, small); err != nil {
				errf("fsync write: %v", err)
				break
			}
			if err := syscall.Fdatasync(fd); err != nil {
				errf("fdatasync: %v", err)
				break
			}
			lats = append(lats, float64(time.Since(t).Nanoseconds())/1e3)
		}
		res.Fsync = dist(lats)
		syscall.Close(fd)
		os.Remove(fpath)
	} else {
		errf("open fsync: %v", err)
	}

	log("disk: %d small files create / sync / stat / delete", smallFiles)
	sdir := filepath.Join(dir, "small")
	content := buf[:1024]
	sf := &res.SmallFiles
	sf.Files = smallFiles
	t = time.Now()
	for i := 0; i < smallFiles; i++ {
		d := filepath.Join(sdir, fmt.Sprintf("d%03d", i%100))
		if i < 100 {
			os.MkdirAll(d, 0o755)
		}
		if err := os.WriteFile(filepath.Join(d, fmt.Sprintf("f%06d", i)), content, 0o644); err != nil {
			errf("small create: %v", err)
			break
		}
	}
	sf.CreateMs = r1(float64(time.Since(t).Microseconds()) / 1e3)
	t = time.Now()
	syscall.Sync()
	sf.SyncMs = r1(float64(time.Since(t).Microseconds()) / 1e3)
	t = time.Now()
	filepath.WalkDir(sdir, func(p string, d fs.DirEntry, err error) error {
		if err == nil {
			d.Info()
		}
		return nil
	})
	sf.StatWalkMs = r1(float64(time.Since(t).Microseconds()) / 1e3)
	t = time.Now()
	os.RemoveAll(sdir)
	sf.DeleteMs = r1(float64(time.Since(t).Microseconds()) / 1e3)
	return res
}

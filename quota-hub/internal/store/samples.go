package store

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"os"
	"syscall"
	"time"

	"quota-hub/internal/model"
)

// sampleRetention covers one calendar month window plus slack.
const sampleRetention = 40 * 24 * time.Hour

// Sample is one confirmed value of a quota window.
type Sample struct {
	At    time.Time
	Used  float64
	Reset time.Time // zero when the provider reported no reset
}

// sampleCache follows an append-only history journal: only new complete lines
// are read after the first call.
type sampleCache struct {
	offset int64
	quotas map[string][]Sample
}

// Samples returns the recorded percentages per quota ID, oldest first. It reads
// the normalized journal only, never raw provider data. Callers must not modify
// the result.
func (s *Store) Samples(id string, now time.Time) (map[string][]Sample, error) {
	s.mu.RLock()
	_, known := s.byID[id]
	closed := s.closed
	s.mu.RUnlock()
	if closed {
		return nil, ErrClosed
	}
	if !known {
		return nil, ErrUnknownID
	}
	s.samplesMu.Lock()
	defer s.samplesMu.Unlock()
	c := s.samples[id]
	if c == nil {
		c = &sampleCache{quotas: map[string][]Sample{}}
		if s.samples == nil {
			s.samples = map[string]*sampleCache{}
		}
		s.samples[id] = c
	}
	if err := c.follow(s.historyPath(id), now.Add(-sampleRetention)); err != nil {
		return nil, err
	}
	out := make(map[string][]Sample, len(c.quotas))
	for quota, list := range c.quotas {
		out[quota] = list[:len(list):len(list)]
	}
	return out, nil
}

func (c *sampleCache) follow(path string, since time.Time) error {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return ErrJournal
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return ErrJournal
	}
	if info.Size() < c.offset { // Replaced or truncated by the operator.
		c.offset, c.quotas = 0, map[string][]Sample{}
	}
	if _, err := f.Seek(c.offset, io.SeekStart); err != nil {
		return ErrJournal
	}
	r := bufio.NewReaderSize(f, 64<<10)
	for {
		line, err := r.ReadBytes('\n')
		if err == io.EOF {
			break // An unfinished line is read again once it is complete.
		}
		if err != nil {
			return ErrJournal
		}
		c.offset += int64(len(line))
		c.add(line, since)
	}
	for quota, list := range c.quotas {
		drop := 0
		for drop < len(list) && list[drop].At.Before(since) {
			drop++
		}
		// Copy rarely, so old samples do not pin memory forever.
		if drop == len(list) {
			delete(c.quotas, quota)
		} else if drop > 256 {
			c.quotas[quota] = append([]Sample(nil), list[drop:]...)
		}
	}
	return nil
}

func (c *sampleCache) add(line []byte, since time.Time) {
	var r struct {
		ObservedAt time.Time     `json:"observed_at"`
		Quotas     []model.Quota `json:"quotas"`
	}
	if json.Unmarshal(line, &r) != nil || r.ObservedAt.Before(since) {
		return
	}
	for _, q := range r.Quotas {
		if q.UsedPercent == nil {
			continue
		}
		v := Sample{At: r.ObservedAt, Used: *q.UsedPercent}
		if q.ObservedAt != nil {
			v.At = *q.ObservedAt
		}
		if q.Window.ResetAt != nil {
			v.Reset = *q.Window.ResetAt
		}
		list := c.quotas[q.ID]
		// Hybrid sources repeat a window that was not confirmed again.
		if n := len(list); n > 0 && !v.At.After(list[n-1].At) {
			continue
		}
		c.quotas[q.ID] = append(list, v)
	}
}

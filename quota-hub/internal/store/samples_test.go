package store

import (
	"errors"
	"os"
	"testing"
	"time"

	"quota-hub/internal/model"
)

func TestSamplesFollowTheJournal(t *testing.T) {
	s, err := Open(t.TempDir(), []model.Definition{{ID: "a", Provider: "p", Product: "x", Source: "s"}})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	now := time.Date(2026, 11, 4, 10, 0, 0, 0, time.UTC)
	read := func() []Sample {
		t.Helper()
		got, err := s.Samples("a", now)
		if err != nil {
			t.Fatal(err)
		}
		return got["w"]
	}
	if len(read()) != 0 {
		t.Fatal("samples without a journal")
	}
	lines := func(text string) {
		t.Helper()
		f, err := os.OpenFile(s.historyPath("a"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if _, err := f.WriteString(text); err != nil {
			t.Fatal(err)
		}
	}
	record := func(at, used string) string {
		return `{"observed_at":"` + at + `","quotas":[{"id":"w","used_percent":` + used + `,"window":{"reset_at":"2026-11-05T00:00:00Z"}}]}`
	}
	lines(record("2026-01-01T00:00:00Z", "99") + "\n" + record("2026-11-04T08:00:00Z", "1") + "\nbroken\n" +
		record("2026-11-04T08:30:00Z", "null") + "\n" + record("2026-11-04T09:00:00Z", "2"))
	if got := read(); len(got) != 1 || got[0].Used != 1 { // too old, broken, unknown and unfinished are skipped
		t.Fatalf("%+v", got)
	}
	lines("\n")
	if got := read(); len(got) != 2 || got[1].Used != 2 || got[1].Reset.IsZero() {
		t.Fatalf("%+v", got)
	}
	if err := os.WriteFile(s.historyPath("a"), []byte(record("2026-11-04T09:30:00Z", "3")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := read(); len(got) != 1 || got[0].Used != 3 {
		t.Fatalf("replaced journal: %+v", got)
	}
	if _, err := s.Samples("nope", now); !errors.Is(err, ErrUnknownID) {
		t.Fatal(err)
	}
}

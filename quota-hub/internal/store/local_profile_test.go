package store

import (
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestLocalProfileOnlyUpdatesMetadataAndDeduplicates(t *testing.T) {
	s := profStore(t, t.TempDir(), true)
	defer s.Close()
	mustCommit(t, s, okUpdate("claude", t0, result(t0, 20)))
	before := getSub(t, s, "claude")
	failures := s.Failures("claude")
	p := prof("native-generation", pEmail, "max")
	if err := s.CommitLocalProfile("claude", *p); err != nil {
		t.Fatal(err)
	}
	after := getSub(t, s, "claude")
	if !eqStr(after.AccountEmail, pEmail) || !eqStr(after.Plan, "max") {
		t.Fatal("missing local metadata")
	}
	after.AccountEmail, after.Plan = before.AccountEmail, before.Plan
	if !reflect.DeepEqual(before, after) || s.Failures("claude") != failures {
		t.Fatal("local profile modified usage")
	}
	statBefore, err := os.Stat(s.statePath("claude"))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.CommitLocalProfile("claude", *p); err != nil {
		t.Fatal(err)
	}
	statAfter, err := os.Stat(s.statePath("claude"))
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(statBefore, statAfter) {
		t.Fatal("unchanged profile rewrote state")
	}
	if err := s.CommitLocalProfile("claude", *prof("other", pEmail2, "pro")); !errors.Is(err, ErrIdentityChanged) {
		t.Fatal("different native generation accepted")
	}
	if err := s.CommitLocalProfile("missing", *p); !errors.Is(err, ErrUnknownID) {
		t.Fatal("unknown subscription accepted")
	}
}

// Claude Code refreshes its access token by itself. The same pinned account with
// a new token must keep showing its email and plan; another account must not.
func TestClaudeTokenRefreshKeepsLocalProfile(t *testing.T) {
	s := profStore(t, t.TempDir(), true)
	defer s.Close()
	hex := func(c string) string { return strings.Repeat(c, 64) }
	gen := func(account, token string) string { return "claude:" + hex(account) + "." + hex(token) }
	mustCommit(t, s, okUpdate("claude", t0, result(t0, 20)))
	if err := s.CommitLocalProfile("claude", *prof(gen("a", "1"), pEmail, "max")); err != nil {
		t.Fatal(err)
	}
	if err := s.VerifyProfileIdentity("claude", gen("a", "2"), true); err != nil {
		t.Fatal(err)
	}
	if err := s.CommitLocalProfile("claude", *prof(gen("a", "2"), pEmail, "max")); err != nil {
		t.Fatalf("refreshed token rejected: %v", err)
	}
	if sub := getSub(t, s, "claude"); !eqStr(sub.AccountEmail, pEmail) || !eqStr(sub.Plan, "max") {
		t.Fatalf("metadata hidden after token refresh: %+v", sub)
	}
	if err := s.VerifyProfileIdentity("claude", gen("b", "3"), true); err != nil {
		t.Fatal(err)
	}
	if err := s.CommitLocalProfile("claude", *prof(gen("b", "3"), pEmail2, "pro")); !errors.Is(err, ErrIdentityChanged) {
		t.Fatalf("another account accepted: %v", err)
	}
	if sub := getSub(t, s, "claude"); sub.AccountEmail != nil || sub.Plan != nil {
		t.Fatalf("metadata visible after account switch: %+v", sub)
	}
}

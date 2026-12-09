package collectors

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"quota-hub/internal/model"
)

func antigravityTestCommand(t *testing.T, script string, args ...string) Collector {
	t.Helper()
	path := filepath.Join(t.TempDir(), "agy-us")
	if script != "" {
		if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script), 0700); err != nil {
			t.Fatal(err)
		}
	}
	c, err := New(Spec{
		Definition: model.Definition{ID: "google-cli", Provider: ProviderGoogle, Source: SourceAntigravityCLI},
		Command:    append([]string{path}, args...),
	}, opts(nil))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestAntigravityCLIUsage(t *testing.T) {
	fixture, err := filepath.Abs("testdata/antigravity-cli-usage.json")
	if err != nil {
		t.Fatal(err)
	}
	c := antigravityTestCommand(t, `
[ "$#" = 4 ] && [ "$2" = '$(exit 17)' ] && [ "$3" = usage ] && [ "$4" = --json ] || exit 64
exec cat "$1"`, fixture, "$(exit 17)")
	res, err := c.Fetch(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if res.Source != SourceAntigravityCLI || !res.ObservedAt.Equal(fakeNow) || res.Plan != nil || res.Raw != nil {
		t.Fatalf("unexpected result metadata: %+v", res)
	}
	want := []struct {
		id, scope, model, reset string
		duration                int64
		remaining               float64
	}{
		{"gemini_5h", "Gemini", "gemini", "2030-01-01T05:00:00Z", 18000, 0},
		{"gemini_weekly", "Gemini", "gemini", "2030-01-08T00:00:00Z", 604800, 75},
		{"3p_5h", "Claude / GPT", "claude,gpt", "", 18000, 100},
		{"3p_weekly", "Claude / GPT", "claude,gpt", "", 604800, 100},
	}
	if len(res.Quotas) != len(want) {
		t.Fatalf("got %d quotas, want %d", len(res.Quotas), len(want))
	}
	for i, w := range want {
		q := res.Quotas[i]
		if q.ID != w.id || q.Scope == nil || *q.Scope != w.scope || q.Model == nil || *q.Model != w.model ||
			q.Unit != "percent" || q.Authority != "provider_reported" || q.UsedPercent == nil || *q.UsedPercent != 100-w.remaining ||
			q.RemainingPercent == nil || *q.RemainingPercent != w.remaining || q.Limited == nil || !*q.Limited ||
			q.ObservedAt == nil || !q.ObservedAt.Equal(fakeNow) || q.Window.DurationSeconds == nil || *q.Window.DurationSeconds != w.duration {
			t.Fatalf("quota %d: %+v", i, q)
		}
		if w.duration == 604800 && (q.Window.Period == nil || *q.Window.Period != "week") ||
			w.duration == 18000 && q.Window.Period != nil {
			t.Fatalf("quota %s has wrong period: %+v", w.id, q.Window)
		}
		reset := ""
		if q.Window.ResetAt != nil {
			reset = q.Window.ResetAt.Format(time.RFC3339)
		}
		if reset != w.reset {
			t.Fatalf("quota %s reset = %q, want %q", w.id, reset, w.reset)
		}
	}
}

func TestAntigravityCLICommandErrors(t *testing.T) {
	for _, tc := range []struct {
		name, script, code string
	}{
		{"missing executable", "", CodeSourceUnavailable},
		{"nonzero exit", "printf 'secret-on-stderr' >&2; exit 4", CodeUpstreamError},
		{"oversized stdout", "exec head -c 262145 /dev/zero", CodeInvalidResponse},
		{"reported failure", `printf '%s' '{"status":"ERROR"}'`, CodeUpstreamError},
		{"timeout", "while :; do :; done", CodeTimeout},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := antigravityTestCommand(t, tc.script)
			ctx := context.Background()
			if tc.name == "timeout" {
				timeoutCtx, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
				defer cancel()
				ctx = timeoutCtx
			}
			res, err := c.Fetch(ctx)
			var info *model.ErrorInfo
			if !errors.As(err, &info) || info.Code != tc.code || len(res.Quotas) != 0 || strings.Contains(err.Error(), "secret-on-stderr") {
				t.Fatalf("got %+v, %v; want %s with no quotas or stderr", res, err, tc.code)
			}
		})
	}
}

func TestParseAntigravityCLIUsage(t *testing.T) {
	const newBucket = `{"id":"future-5h","remaining_fraction":"unknown format"}`
	const unusedBucket = `{"id":"gemini-5h","remaining_fraction":0,"reset_time":"1970-01-01T00:00:00Z"}`
	const missingFraction = `{"id":"gemini-5h","reset_time":"2030-01-01T05:00:00Z"}`
	const badFraction = `{"id":"gemini-5h","remaining_fraction":1.1,"reset_time":"2030-01-01T05:00:00Z"}`
	const badReset = `{"id":"gemini-5h","remaining_fraction":0.5,"reset_time":"unknown"}`
	body := func(buckets string) []byte {
		return fmt.Appendf(nil, `{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"buckets":[%s]}]}}}`, buckets)
	}
	for name, payload := range map[string][]byte{
		"unknown only":      body(newBucket),
		"duplicate":         body(unusedBucket + "," + unusedBucket),
		"missing fraction":  body(missingFraction),
		"bad fraction":      body(badFraction),
		"bad reset":         body(badReset),
		"trailing data":     append(body(unusedBucket), []byte(`{}`)...),
		"missing status":    []byte(`{"command":{"name":"usage"}}`),
		"wrong command":     []byte(`{"status":"SUCCESS","command":{"name":"other"}}`),
		"malformed payload": []byte(`{"status":"SUCCESS"`),
	} {
		t.Run(name, func(t *testing.T) {
			quotas, err := parseAntigravityCLIUsage(payload, fakeNow)
			var info *model.ErrorInfo
			if !errors.As(err, &info) || info.Code != CodeInvalidResponse || len(quotas) != 0 {
				t.Fatalf("got %+v, %v; want invalid_response with no quotas", quotas, err)
			}
		})
	}
	quotas, err := parseAntigravityCLIUsage(body(newBucket+","+unusedBucket), fakeNow)
	if err != nil || len(quotas) != 1 || quotas[0].Window.ResetAt != nil || *quotas[0].RemainingPercent != 100 {
		t.Fatalf("got %+v, %v; want only unused Gemini window", quotas, err)
	}

	// An expired third-party window comes without reset_time; Gemini must still show.
	const gemini = `{"id":"gemini-weekly","remaining_fraction":0.92,"reset_time":"2030-01-07T00:00:00Z"}`
	const noReset = `{"id":"3p-5h","window":"5h","remaining_fraction":1}`
	quotas, err = parseAntigravityCLIUsage(body(gemini+","+noReset+","+badReset), fakeNow)
	if err != nil || len(quotas) != 2 {
		t.Fatalf("got %+v, %v; want Gemini weekly and 3p 5h", quotas, err)
	}
	for _, q := range quotas {
		switch q.ID {
		case "gemini_weekly":
			if q.Window.ResetAt == nil || *q.RemainingPercent != 92 {
				t.Fatalf("gemini weekly: %+v", q)
			}
		case "3p_5h":
			if q.Window.ResetAt != nil || *q.RemainingPercent != 100 {
				t.Fatalf("3p 5h: %+v", q)
			}
		default:
			t.Fatalf("unexpected quota %q", q.ID)
		}
	}
}

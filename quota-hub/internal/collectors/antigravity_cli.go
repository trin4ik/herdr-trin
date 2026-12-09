package collectors

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"os/exec"
	"sort"
	"time"

	"quota-hub/internal/model"
)

type antigravityCLICollector struct {
	base
	path string
	args []string
}

func (c *antigravityCLICollector) Fetch(parent context.Context) (model.Result, error) {
	ctx, cancel := c.context(parent)
	defer cancel()

	stdout := cliStdout{cancel: cancel}
	cmd := exec.CommandContext(ctx, c.path, c.args...)
	cmd.Stdout = &stdout
	// Leave stderr on the null device: it may contain credentials or private paths.
	cmd.WaitDelay = time.Second
	err := cmd.Run()
	switch {
	case stdout.overflow:
		return model.Result{}, fail(CodeInvalidResponse)
	case ctx.Err() != nil:
		return model.Result{}, classifyTransport(ctx, err)
	case err != nil:
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			log.Printf("Antigravity CLI usage failed (exit code %d; stderr omitted)", exit.ExitCode())
			return model.Result{}, fail(CodeUpstreamError)
		}
		return model.Result{}, fail(CodeSourceUnavailable)
	}

	observed := c.now().UTC()
	quotas, err := parseAntigravityCLIUsage(stdout.body.Bytes(), observed)
	if err != nil {
		return model.Result{}, err
	}
	return model.Result{Source: SourceAntigravityCLI, ObservedAt: observed, Quotas: quotas}, nil
}

type cliStdout struct {
	body     bytes.Buffer
	cancel   context.CancelFunc
	overflow bool
}

func (w *cliStdout) Write(p []byte) (int, error) {
	if len(p) > maxBodyBytes-w.body.Len() {
		w.overflow = true
		w.cancel()
		return 0, errors.New("Antigravity CLI stdout exceeds limit")
	}
	return w.body.Write(p)
}

func parseAntigravityCLIUsage(body []byte, observed time.Time) ([]model.Quota, error) {
	var reply struct {
		Status  string `json:"status"`
		Command struct {
			Name string `json:"name"`
			Data struct {
				Groups []struct {
					Buckets []json.RawMessage `json:"buckets"`
				} `json:"groups"`
			} `json:"data"`
		} `json:"command"`
	}
	if json.Unmarshal(body, &reply) != nil || reply.Status == "" {
		return nil, fail(CodeInvalidResponse)
	}
	if reply.Status != "SUCCESS" {
		return nil, fail(CodeUpstreamError)
	}
	if reply.Command.Name != "usage" {
		return nil, fail(CodeInvalidResponse)
	}

	seen := make(map[string]bool)
	var ordered []orderedGoogleQuota
	for _, group := range reply.Command.Data.Groups {
		for _, raw := range group.Buckets {
			bucket := asObject(raw)
			id, _ := asString(bucket["id"])
			switch id {
			case "gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly":
			default:
				continue
			}
			if seen[id] {
				return nil, fail(CodeInvalidResponse)
			}
			seen[id] = true

			fraction, resetAt, ok := antigravityCLIBucket(bucket)
			if !ok {
				// One unreadable bucket must not hide the others.
				log.Printf("Antigravity CLI usage: skipped malformed bucket %q", id)
				continue
			}
			// The allowlisted ID determines both the pool and its cadence.
			quota, priority := mapGoogleBucket(id, "", "", "", fraction, resetAt, observed)
			ordered = append(ordered, orderedGoogleQuota{priority: priority, quota: quota})
		}
	}
	if len(ordered) == 0 {
		return nil, fail(CodeInvalidResponse)
	}
	sort.Slice(ordered, func(i, j int) bool { return ordered[i].priority < ordered[j].priority })
	quotas := make([]model.Quota, len(ordered))
	for i, item := range ordered {
		quotas[i] = item.quota
	}
	return quotas, nil
}

// antigravityCLIBucket reads one allowlisted bucket. An unused window comes
// either with epoch zero as reset_time (and a meaningless fraction) or with no
// reset_time at all and its real fraction.
func antigravityCLIBucket(bucket map[string]json.RawMessage) (float64, *time.Time, bool) {
	fraction, hasFraction := asNumber(bucket["remaining_fraction"])
	validFraction := hasFraction && fraction >= 0 && fraction <= 1
	reset, _ := asString(bucket["reset_time"])
	if reset == "" {
		return fraction, nil, validFraction
	}
	resetTime, err := time.Parse(time.RFC3339, reset)
	if err != nil {
		return 0, nil, false
	}
	if resetTime.Equal(time.Unix(0, 0)) {
		return 1, nil, true
	}
	return fraction, tptr(resetTime), validFraction
}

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

			reset, _ := asString(bucket["reset_time"])
			resetTime, err := time.Parse(time.RFC3339, reset)
			if err != nil {
				return nil, fail(CodeInvalidResponse)
			}
			resetAt := tptr(resetTime)
			fraction := 1.0
			if resetTime.Equal(time.Unix(0, 0)) {
				resetAt = nil // The CLI reports epoch zero for an unused window.
			} else {
				var ok bool
				fraction, ok = asNumber(bucket["remaining_fraction"])
				if !ok || fraction < 0 || fraction > 1 {
					return nil, fail(CodeInvalidResponse)
				}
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

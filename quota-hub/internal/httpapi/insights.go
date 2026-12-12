package httpapi

import (
	"encoding/json"
	"math"
	"net/http"
	"time"

	"quota-hub/internal/model"
	"quota-hub/internal/store"
)

const (
	maxPoints   = 400 // per window; enough for a chart, small enough for a phone
	maxPrevious = 40  // a week of five-hour windows is at most 34
)

type insights struct {
	SchemaVersion    int                    `json:"schema_version"`
	GeneratedAt      time.Time              `json:"generated_at"`
	UsageGeneratedAt *time.Time             `json:"usage_generated_at"`
	Subscriptions    []subscriptionInsights `json:"subscriptions"`
}

type subscriptionInsights struct {
	ID     string          `json:"id"`
	Quotas []quotaInsights `json:"quotas"`
}

type quotaInsights struct {
	ID string `json:"id"`
	// Points are [unix seconds, used percent] of the current window instance.
	Points   [][2]float64     `json:"points"`
	Previous []previousWindow `json:"previous"`
	// Models is absent when the local ledger has no breakdown for this window.
	Models []modelUsage `json:"models,omitempty"`
}

// previousWindow is a finished instance with any use. A provider may reset early:
// then LastSeenAt is well before ResetAt.
type previousWindow struct {
	ResetAt     time.Time `json:"reset_at"`
	FirstSeenAt time.Time `json:"first_seen_at"`
	LastSeenAt  time.Time `json:"last_seen_at"`
	PeakPercent float64   `json:"peak_percent"`
}

type modelUsage struct {
	Provider         *string `json:"provider"`
	Model            *string `json:"model"`
	Calls            int     `json:"calls"`
	CostUSD          float64 `json:"cost_usd"`
	Unpriced         int     `json:"unpriced"`
	InputTokens      int64   `json:"input_tokens"`
	OutputTokens     int64   `json:"output_tokens"`
	ReasoningTokens  int64   `json:"reasoning_tokens"`
	CacheReadTokens  int64   `json:"cache_read_tokens"`
	CacheWriteTokens int64   `json:"cache_write_tokens"`
}

// insights explains the current snapshot with recorded history. Like quotas it
// never contacts a provider.
func (a *api) insights(w http.ResponseWriter) {
	if !a.st.Ready() {
		write(w, http.StatusServiceUnavailable, []byte(`{"error":"not_ready"}`))
		return
	}
	now := a.now()
	snapshot := a.st.Snapshot(now)
	summary := a.usage.current(now)
	out := insights{SchemaVersion: model.SchemaVersion, GeneratedAt: now.UTC(), Subscriptions: []subscriptionInsights{}}
	if summary != nil {
		if at, err := time.Parse(time.RFC3339, summary.GeneratedAt); err == nil {
			out.UsageGeneratedAt = &at
		}
	}
	for si := range snapshot.Subscriptions {
		sub := &snapshot.Subscriptions[si]
		item := subscriptionInsights{ID: sub.ID, Quotas: []quotaInsights{}}
		samples, err := a.st.Samples(sub.ID, now)
		if err != nil {
			write(w, http.StatusInternalServerError, []byte(`{"error":"internal"}`))
			return
		}
		for qi := range sub.Quotas {
			q := &sub.Quotas[qi]
			entry := quotaInsights{ID: q.ID}
			entry.Points, entry.Previous = windowHistory(samples[q.ID], q.Window.ResetAt)
			if current := matchUsage(summary, sub.ID, q); current != nil {
				for _, m := range current.ByModel {
					entry.Models = append(entry.Models, modelUsage{
						Provider: m.Provider, Model: m.Model, Calls: m.Calls, CostUSD: m.USD, Unpriced: m.Unpriced,
						InputTokens: m.Tokens.Input, OutputTokens: m.Tokens.Output, ReasoningTokens: m.Tokens.Reasoning,
						CacheReadTokens: m.Tokens.CacheRead, CacheWriteTokens: m.Tokens.CacheWrite,
					})
				}
			}
			item.Quotas = append(item.Quotas, entry)
		}
		out.Subscriptions = append(out.Subscriptions, item)
	}
	body, err := json.Marshal(out)
	if err != nil {
		write(w, http.StatusInternalServerError, []byte(`{"error":"internal"}`))
		return
	}
	write(w, http.StatusOK, body)
}

// windowHistory splits samples into window instances by reset time. Instances
// that were never used are skipped: an idle window slides its reset on every poll.
func windowHistory(samples []store.Sample, reset *time.Time) ([][2]float64, []previousWindow) {
	points, previous := [][2]float64{}, []previousWindow{}
	for start := 0; start < len(samples); {
		end, peak := start, 0.0
		for end < len(samples) && sameInstance(samples[start].Reset, samples[end].Reset) {
			peak = math.Max(peak, samples[end].Used)
			end++
		}
		group := samples[start:end]
		start = end
		if group[0].Reset.IsZero() {
			continue
		}
		if end == len(samples) && reset != nil && sameReset(group[0].Reset, *reset) {
			points = compact(group)
		} else if peak > 0 {
			previous = append(previous, previousWindow{ResetAt: group[0].Reset, FirstSeenAt: group[0].At,
				LastSeenAt: group[len(group)-1].At, PeakPercent: round(peak)})
		}
	}
	if len(previous) > maxPrevious {
		previous = previous[len(previous)-maxPrevious:]
	}
	return points, previous
}

func sameInstance(a, b time.Time) bool {
	return a.IsZero() == b.IsZero() && sameReset(a, b)
}

// compact keeps both ends of every plateau and, above maxPoints, the last value
// of each equal time slot.
func compact(group []store.Sample) [][2]float64 {
	kept := make([]store.Sample, 0, len(group))
	for i, v := range group {
		if i > 0 && i < len(group)-1 && group[i-1].Used == v.Used && group[i+1].Used == v.Used {
			continue
		}
		kept = append(kept, v)
	}
	if len(kept) > maxPoints {
		first, span := kept[0].At, kept[len(kept)-1].At.Sub(kept[0].At)
		slot := func(v store.Sample) int64 { return int64(v.At.Sub(first)) / (int64(span)/(maxPoints-1) + 1) }
		thin := kept[:0:0]
		for i, v := range kept {
			if i == 0 || i == len(kept)-1 || slot(v) != slot(kept[i+1]) {
				thin = append(thin, v)
			}
		}
		kept = thin
	}
	points := make([][2]float64, len(kept))
	for i, v := range kept {
		points[i] = [2]float64{float64(v.At.Unix()), round(v.Used)}
	}
	return points
}

func round(v float64) float64 { return math.Round(v*100) / 100 }

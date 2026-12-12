package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"quota-hub/internal/model"
	"quota-hub/internal/store"
)

func TestVisualShellIsPublicAndSelfContained(t *testing.T) {
	now := t0
	srv, _, _ := setup(t, &now)
	for p, want := range map[string]string{
		"/v1/visual": "text/html", "/v1/visual/app.css": "text/css", "/v1/visual/app.js": "text/javascript",
		"/v1/visual/forecast.js": "text/javascript", "/v1/visual/icons.js": "text/javascript",
	} {
		resp, body := do(t, "GET", srv.URL+p, "")
		if resp.StatusCode != 200 || !strings.HasPrefix(resp.Header.Get("Content-Type"), want) || len(body) < 500 {
			t.Fatalf("%s: %d %s", p, resp.StatusCode, resp.Header.Get("Content-Type"))
		}
		csp := resp.Header.Get("Content-Security-Policy")
		if !strings.Contains(csp, "default-src 'none'") || strings.Contains(csp, "unsafe") {
			t.Fatalf("%s: %q", p, csp)
		}
	}
	for _, p := range []string{"/v1/visual/", "/v1/visual/index.html", "/v1/visual/nope.js"} {
		if resp, _ := do(t, "GET", srv.URL+p, ""); resp.StatusCode != 404 {
			t.Fatalf("%s: %d", p, resp.StatusCode)
		}
	}
	// The shell is open, the data behind it is not.
	if resp, body := do(t, "GET", srv.URL+"/v1/insights", ""); resp.StatusCode != 401 || strings.Contains(body, "subscriptions") {
		t.Fatalf("%d %s", resp.StatusCode, body)
	}
}

func TestRootSendsBrowsersToThePage(t *testing.T) {
	now := t0
	_, s, _ := setup(t, &now)
	h := NewUnauthenticated(s, func() time.Time { return now })
	for accept, want := range map[string]int{"text/html,application/xhtml+xml,*/*;q=0.8": 302, "*/*": 200, "application/json": 200, "": 200} {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.Header.Set("Accept", accept)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != want || rec.Header().Get("Vary") != "Accept" || want == 302 && rec.Header().Get("Location") != "/v1/visual" {
			t.Fatalf("%q: %d %v", accept, rec.Code, rec.Header())
		}
	}
}

func TestInsights(t *testing.T) {
	now := t0
	_, s, dir := setup(t, &now)
	first, second := t0.Add(5*time.Hour), t0.Add(10*time.Hour)
	commit := func(at, reset time.Time, used float64) {
		t.Helper()
		err := s.Commit(model.Update{ID: "claude", AttemptAt: at, NextAttemptAt: at.Add(time.Minute), Result: &model.Result{
			ObservedAt: at, Raw: json.RawMessage(`{"access_token":"` + rawSec + `"}`),
			Quotas: []model.Quota{{ID: "5h", UsedPercent: &used, Window: model.Window{ResetAt: &reset}}},
		}})
		if err != nil {
			t.Fatal(err)
		}
	}
	commit(t0, first, 10)
	commit(t0.Add(4*time.Hour), first.Add(90*time.Second), 80)
	commit(t0.Add(5*time.Hour), second, 0)
	commit(t0.Add(6*time.Hour), second, 5)
	now = t0.Add(6 * time.Hour)

	summary := filepath.Join(dir, "summary.json")
	body := `{"generatedAt":"` + now.Format(time.RFC3339) + `","current":[{"subscription":"claude","quota":"5h","reset":"` +
		second.Format(time.RFC3339) + `","calls":3,"usd":1.5,"byModel":[{"provider":"anthropic","model":"opus","calls":3,"usd":1.5,"tokens":{"input":7}}]}]}`
	if err := os.WriteFile(summary, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	h := NewUnauthenticated(s, func() time.Time { return now }, summary)
	get := func() quotaInsights {
		t.Helper()
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/insights", nil))
		if rec.Code != 200 || strings.Contains(rec.Body.String(), rawSec) {
			t.Fatal(rec.Code, rec.Body.String())
		}
		var out insights
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || len(out.Subscriptions) != 2 || len(out.Subscriptions[0].Quotas) != 1 {
			t.Fatal(err, rec.Body.String())
		}
		return out.Subscriptions[0].Quotas[0]
	}
	q := get()
	if len(q.Points) != 2 || q.Points[1] != [2]float64{float64(now.Unix()), 5} {
		t.Fatalf("%+v", q.Points)
	}
	if len(q.Previous) != 1 || q.Previous[0].PeakPercent != 80 || !q.Previous[0].ResetAt.Equal(first) {
		t.Fatalf("%+v", q.Previous)
	}
	if len(q.Models) != 1 || *q.Models[0].Model != "opus" || q.Models[0].InputTokens != 7 {
		t.Fatalf("%+v", q.Models)
	}
	// The journal is followed incrementally.
	now = t0.Add(7 * time.Hour)
	commit(now, second, 9)
	if q = get(); len(q.Points) != 3 || q.Points[2][1] != 9 {
		t.Fatalf("%+v", q.Points)
	}
}

func TestCompactBoundsPoints(t *testing.T) {
	group := make([]store.Sample, 5000)
	for i := range group {
		group[i] = store.Sample{At: t0.Add(time.Duration(i) * time.Minute), Used: float64(i%7) + float64(i)/100}
	}
	points := compact(group)
	if len(points) > maxPoints+1 || points[0][0] != float64(t0.Unix()) || points[len(points)-1][0] != float64(group[4999].At.Unix()) {
		t.Fatal(len(points))
	}
	flat := compact([]store.Sample{{At: t0, Used: 1}, {At: t0.Add(1), Used: 1}, {At: t0.Add(2), Used: 1}, {At: t0.Add(3), Used: 2}})
	if len(flat) != 3 {
		t.Fatal(flat)
	}
}

// Package httpapi serves the cached public snapshot. It never contacts providers.
package httpapi

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"

	"quota-hub/internal/store"
)

type api struct {
	st    *store.Store
	token [sha256.Size]byte
	has   bool
	open  bool
	now   func() time.Time
	usage usageFile
}

// New returns the handler. With an empty token every protected endpoint answers
// 401, so a misconfigured caller can never expose the snapshot unauthenticated.
// now defaults to time.Now.
func New(s *store.Store, token string, now func() time.Time, usagePath ...string) http.Handler {
	if now == nil {
		now = time.Now
	}
	return &api{st: s, token: sha256.Sum256([]byte(token)), has: token != "", now: now, usage: newUsageFile(usagePath)}
}

// NewUnauthenticated is an explicit operator opt-out. The listener and network
// proxy must enforce the chosen private-network boundary. New stays fail-closed.
func NewUnauthenticated(s *store.Store, now func() time.Time, usagePath ...string) http.Handler {
	if now == nil {
		now = time.Now
	}
	return &api{st: s, open: true, now: now, usage: newUsageFile(usagePath)}
}

func (a *api) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")

	var handler func(http.ResponseWriter)
	protected := false
	if r.URL.Path == "/" {
		h.Set("Vary", "Accept")
	}
	switch r.URL.Path {
	case "/", "/v1/quotas":
		handler, protected = a.quotas, true
		// A person opening the bare address wants the page; API clients keep JSON.
		if r.URL.Path == "/" && strings.Contains(r.Header.Get("Accept"), "text/html") {
			handler, protected = redirectToVisual, false
		}
	case "/v1/insights":
		handler, protected = a.insights, true
	case "/v1/visual", "/v1/visual/app.css", "/v1/visual/app.js", "/v1/visual/forecast.js", "/v1/visual/icons.js":
		// Static shell without data: the page itself reads the protected endpoints.
		handler = visual(path.Base(r.URL.Path))
	case "/healthz":
		handler = func(w http.ResponseWriter) { write(w, http.StatusOK, []byte(`{"status":"ok"}`)) }
	case "/readyz":
		handler = a.ready
	default:
		write(w, http.StatusNotFound, []byte(`{"error":"not_found"}`))
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		h.Set("Allow", "GET, HEAD")
		write(w, http.StatusMethodNotAllowed, []byte(`{"error":"method_not_allowed"}`))
		return
	}
	if protected && !a.open && !a.authorized(r) {
		h.Set("WWW-Authenticate", `Bearer realm="quota-hub"`)
		write(w, http.StatusUnauthorized, []byte(`{"error":"unauthorized"}`))
		return
	}
	handler(w)
}

func (a *api) authorized(r *http.Request) bool {
	if !a.has {
		return false
	}
	const prefix = "Bearer "
	v := r.Header.Get("Authorization")
	if len(v) <= len(prefix) || !strings.EqualFold(v[:len(prefix)], prefix) {
		return false
	}
	got := sha256.Sum256([]byte(strings.TrimSpace(v[len(prefix):])))
	return subtle.ConstantTimeCompare(got[:], a.token[:]) == 1
}

func (a *api) quotas(w http.ResponseWriter) {
	if !a.st.Ready() {
		write(w, http.StatusServiceUnavailable, []byte(`{"error":"not_ready"}`))
		return
	}
	now := a.now()
	snapshot := a.st.Snapshot(now)
	a.usage.attach(&snapshot, now)
	body, err := json.Marshal(snapshot)
	if err != nil {
		write(w, http.StatusInternalServerError, []byte(`{"error":"internal"}`))
		return
	}
	write(w, http.StatusOK, body)
}

func (a *api) ready(w http.ResponseWriter) {
	if a.st.Ready() {
		write(w, http.StatusOK, []byte(`{"status":"ready"}`))
		return
	}
	write(w, http.StatusServiceUnavailable, []byte(`{"status":"not_ready"}`))
}

// write sends body; net/http drops it for HEAD while keeping Content-Length.
func write(w http.ResponseWriter, code int, body []byte) {
	w.Header().Set("Content-Length", strconv.Itoa(len(body)+1))
	w.WriteHeader(code)
	_, _ = w.Write(append(body, '\n'))
}

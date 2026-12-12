package httpapi

import (
	"embed"
	"net/http"
	"path"
)

//go:embed web
var web embed.FS

// The page loads nothing from other origins and cannot be framed.
const visualCSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

var visualTypes = map[string]string{
	".html": "text/html; charset=utf-8",
	".css":  "text/css; charset=utf-8",
	".js":   "text/javascript; charset=utf-8",
}

func visual(name string) func(http.ResponseWriter) {
	if name == "visual" {
		name = "index.html"
	}
	return func(w http.ResponseWriter) {
		body, err := web.ReadFile("web/" + name)
		if err != nil {
			write(w, http.StatusInternalServerError, []byte(`{"error":"internal"}`))
			return
		}
		h := w.Header()
		h.Set("Content-Type", visualTypes[path.Ext(name)])
		h.Set("Content-Security-Policy", visualCSP)
		h.Set("Referrer-Policy", "no-referrer")
		write(w, http.StatusOK, body)
	}
}

func redirectToVisual(w http.ResponseWriter) {
	w.Header().Set("Location", "/v1/visual")
	write(w, http.StatusFound, []byte(`{"location":"/v1/visual"}`))
}

// Package csp applies Selflify site policies after try_files and before file_server.
// Files are treated as opaque bytes, never as executable Caddy templates.
package csp

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"net/http"
	"path"
	"slices"
	"strings"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/caddyconfig/httpcaddyfile"
	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

const marker = "CSP_NONCE"

func init() {
	caddy.RegisterModule(handler{})
	httpcaddyfile.RegisterHandlerDirective("selflify_csp", parse)
}

type handler struct {
	Default string            `json:"default,omitempty"`
	Routes  map[string]string `json:"routes,omitempty"`
	Header  string            `json:"header,omitempty"`
	Files   []string          `json:"files,omitempty"`
	Proxy   bool              `json:"proxy,omitempty"`
}

func (handler) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{
		ID:  "http.handlers.selflify_csp",
		New: func() caddy.Module { return new(handler) },
	}
}

func parse(h httpcaddyfile.Helper) (caddyhttp.MiddlewareHandler, error) {
	cfg := handler{Routes: make(map[string]string)}
	h.Next()
	for h.NextBlock(0) {
		switch h.Val() {
		case "default":
			if !h.AllArgs(&cfg.Default) {
				return nil, h.ArgErr()
			}
		case "route":
			var pattern, policy string
			if !h.AllArgs(&pattern, &policy) {
				return nil, h.ArgErr()
			}
			cfg.Routes[pattern] = policy
		case "nonce":
			if !h.Args(&cfg.Header) {
				return nil, h.ArgErr()
			}
			cfg.Files = h.RemainingArgs()
		case "proxy":
			cfg.Proxy = true
		default:
			return nil, h.Errf("unknown selflify_csp option %q", h.Val())
		}
	}
	return cfg, nil
}

func (cfg handler) policy(original string) string {
	p := path.Clean(original)
	if p != "/" && strings.HasSuffix(original, "/") {
		p += "/"
	}
	if policy, ok := cfg.Routes[p]; ok {
		return policy
	}
	best, policy := 0, cfg.Default
	for pattern, value := range cfg.Routes {
		if prefix, ok := strings.CutSuffix(pattern, "*"); ok && len(prefix) > best && strings.HasPrefix(p, prefix) {
			best, policy = len(prefix), value
		}
	}
	return policy
}

func (cfg handler) ServeHTTP(w http.ResponseWriter, r *http.Request, next caddyhttp.Handler) error {
	original := r.Context().Value(caddyhttp.OriginalRequestCtxKey).(http.Request)
	policy := cfg.policy(original.URL.Path)
	if cfg.Proxy && cfg.Header != "" {
		// The container must never see a client-supplied nonce, even on a
		// route without a nonce source. Leave the original request intact.
		r = r.Clone(r.Context())
		r.Header.Del("X-CSP-Nonce")
	}
	replace := !cfg.Proxy && slices.Contains(cfg.Files, path.Clean(r.URL.Path))
	// With the policy managed by the app, the proxy has no route rules to
	// match. Supply a nonce to the app without setting a CSP response header.
	proxyNonceOnly := cfg.Proxy && cfg.Header != "" && cfg.Default == "" && len(cfg.Routes) == 0
	if !replace && !proxyNonceOnly && policy == "" {
		return next.ServeHTTP(w, r)
	}

	out := &response{ResponseWriter: w, policy: policy, header: cfg.Header, replace: replace}
	if cfg.Header != "" && (replace || proxyNonceOnly || strings.Contains(policy, marker)) {
		var random [18]byte
		if _, err := rand.Read(random[:]); err != nil {
			return caddyhttp.Error(http.StatusInternalServerError, err)
		}
		out.nonce = base64.RawStdEncoding.EncodeToString(random[:])
		out.policy = strings.ReplaceAll(policy, marker, out.nonce)
		// A partial or revalidated response could pair an old body with a new nonce.
		if r.Method == http.MethodGet || r.Method == http.MethodHead {
			for _, name := range []string{"If-None-Match", "If-Modified-Since", "Range", "If-Range"} {
				r.Header.Del(name)
			}
		}
		if cfg.Proxy {
			// Only the app knows which parts of dynamic HTML it can trust.
			r.Header.Set("X-CSP-Nonce", out.nonce)
		}
	}
	if err := next.ServeHTTP(out, r); err != nil {
		return err
	}
	if len(out.tail) > 0 {
		_, err := w.Write(out.tail)
		return err
	}
	return nil
}

type response struct {
	http.ResponseWriter
	policy, header, nonce string
	replace, committed    bool
	tail                  []byte
}

func (w *response) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *response) WriteHeader(status int) {
	if status < 200 {
		w.ResponseWriter.WriteHeader(status)
		return
	}
	if w.committed {
		return
	}
	w.committed = true
	h := w.Header()
	if w.policy != "" {
		h.Set("Content-Security-Policy", w.policy)
	}
	if w.nonce != "" {
		h.Set(w.header, w.nonce)
		h.Set("Cache-Control", "private, no-store")
		for _, name := range []string{"ETag", "Last-Modified", "Accept-Ranges"} {
			h.Del(name)
		}
	}
	w.replace = w.replace && status == http.StatusOK
	if w.replace {
		h.Del("Content-Length")
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *response) Write(p []byte) (int, error) {
	if !w.committed {
		w.WriteHeader(http.StatusOK)
	}
	if !w.replace {
		return w.ResponseWriter.Write(p)
	}
	// Keep only a potential partial marker between file_server writes.
	data := p
	if len(w.tail) != 0 {
		data = append(w.tail, p...)
	}
	n := min(len(data), len(marker)-1)
	for n > 0 && !bytes.HasSuffix(data, []byte(marker[:n])) {
		n--
	}
	w.tail = bytes.Clone(data[len(data)-n:])
	body := data[:len(data)-n]
	if bytes.Contains(body, []byte(marker)) {
		body = bytes.ReplaceAll(body, []byte(marker), []byte(w.nonce))
	}
	if _, err := w.ResponseWriter.Write(body); err != nil {
		return 0, err
	}
	return len(p), nil
}

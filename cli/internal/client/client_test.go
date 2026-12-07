package client

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestNewClientValidationAndAccessors(t *testing.T) {
	if _, err := New(Options{}); err == nil {
		t.Fatal("New(empty) error = nil, want error")
	}
	if _, err := New(Options{BaseURL: "not-a-url"}); err == nil {
		t.Fatal("New(invalid url) error = nil, want error")
	}
	if _, err := New(Options{BaseURL: "http://"}); err == nil {
		t.Fatal("New(missing host) error = nil, want error")
	}

	c, err := New(Options{
		BaseURL: "https://nexus.example.com///",
		Token:   "  tok_123  ",
		Session: "  sess_456  ",
	})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	if c.BaseURL() != "https://nexus.example.com" {
		t.Errorf("BaseURL() = %q, want https://nexus.example.com", c.BaseURL())
	}
	if !c.HasToken() || !c.HasSession() {
		t.Errorf("HasToken=%v HasSession=%v, want both true", c.HasToken(), c.HasSession())
	}

	c.SetToken("")
	c.SetSession("", "")
	if c.HasToken() || c.HasSession() {
		t.Errorf("after clearing, HasToken=%v HasSession=%v, want both false", c.HasToken(), c.HasSession())
	}
}

func TestSystemAndHealthEndpoints(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-Nexus-Edition", "cloud")
			w.Header().Set("X-Nexus-Version", "2.4.1")
			_, _ = w.Write([]byte(`{"ok":true,"service":"nexusdock-workers"}`))

		case r.Method == http.MethodGet && r.URL.Path == "/ready":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ready":true,"d1":"ok"}`))

		case r.Method == http.MethodGet && r.URL.Path == "/v1/system/status":
			if got := r.Header.Get("Cookie"); got != "nexus_session=sess_sys" {
				http.Error(w, `{"error":{"code":"UNAUTHORIZED","message":"missing cookie"}}`, http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true,"uptime_seconds":1234}`))

		case r.Method == http.MethodGet && r.URL.Path == "/v1/system/ops":
			if got := r.Header.Get("Cookie"); got != "nexus_session=sess_sys" {
				http.Error(w, `{"message":"unauthorized"}`, http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true,"queues":2}`))

		case r.Method == http.MethodGet && r.URL.Path == "/v1/system/usage":
			if got := r.Header.Get("Cookie"); got != "nexus_session=sess_sys" {
				w.Header().Set("X-Request-Id", "req-usage-401")
				http.Error(w, "plain error body", http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true,"requests_24h":99}`))

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c, err := New(Options{
		BaseURL:    srv.URL,
		Session:    "sess_sys",
		HTTPClient: srv.Client(),
	})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	ctx := context.Background()

	h, err := c.Health(ctx)
	if err != nil {
		t.Fatalf("Health() error = %v", err)
	}
	if !h.OK || h.Service != "nexusdock-workers" || h.Edition != "cloud" || h.Version != "2.4.1" {
		t.Errorf("Health() = %+v, want ok=true service=nexusdock-workers edition=cloud version=2.4.1", h)
	}

	ready, err := c.Ready(ctx)
	if err != nil {
		t.Fatalf("Ready() error = %v", err)
	}
	if !strings.Contains(string(ready), `"ready":true`) {
		t.Errorf("Ready() = %s, want ready:true", string(ready))
	}

	status, err := c.SystemStatus(ctx)
	if err != nil {
		t.Fatalf("SystemStatus() error = %v", err)
	}
	if !strings.Contains(string(status), `"uptime_seconds":1234`) {
		t.Errorf("SystemStatus() = %s", string(status))
	}

	ops, err := c.SystemOps(ctx)
	if err != nil {
		t.Fatalf("SystemOps() error = %v", err)
	}
	if !strings.Contains(string(ops), `"queues":2`) {
		t.Errorf("SystemOps() = %s", string(ops))
	}

	usage, err := c.SystemUsage(ctx)
	if err != nil {
		t.Fatalf("SystemUsage() error = %v", err)
	}
	if !strings.Contains(string(usage), `"requests_24h":99`) {
		t.Errorf("SystemUsage() = %s", string(usage))
	}

	// Verify APIError parsing for structured error, plain message, and raw text.
	unauthClient, _ := New(Options{BaseURL: srv.URL, HTTPClient: srv.Client()})
	_, err = unauthClient.SystemStatus(ctx)
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Status != 401 || apiErr.Code != "UNAUTHORIZED" || apiErr.Message != "missing cookie" {
		t.Errorf("SystemStatus unauth err = %v, want structured 401 UNAUTHORIZED", err)
	}
	_, err = unauthClient.SystemOps(ctx)
	if !errors.As(err, &apiErr) || apiErr.Status != 401 || apiErr.Message != "unauthorized" {
		t.Errorf("SystemOps unauth err = %v, want message 401", err)
	}
	_, err = unauthClient.SystemUsage(ctx)
	if !errors.As(err, &apiErr) || apiErr.Status != 401 || apiErr.RequestID != "req-usage-401" || apiErr.Message != "plain error body" {
		t.Errorf("SystemUsage unauth err = %v, want plain 401 with request id", err)
	}
}

func TestAuthFlowAndMCPToken(t *testing.T) {
	var csrfCalls atomic.Int32
	var logoutCalled atomic.Bool
	currentToken := "nd_mcp_initial_token"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/auth/login":
			var req struct {
				Username   string `json:"username"`
				Password   string `json:"password"`
				RememberMe bool   `json:"remember_me"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			if req.Username == "no-cookie" {
				_, _ = w.Write([]byte(`{"ok":true,"session":{"id":"s_nocookie","username":"no-cookie"}}`))
				return
			}
			if req.Username != "admin" || req.Password != "secret" || !req.RememberMe {
				http.Error(w, `{"error":{"code":"INVALID_CREDENTIALS","message":"bad credentials"}}`, http.StatusUnauthorized)
				return
			}
			http.SetCookie(w, &http.Cookie{
				Name:     SessionCookieName,
				Value:    "sess_logged_in_123",
				HttpOnly: true,
				Path:     "/",
			})
			_, _ = w.Write([]byte(`{"ok":true,"session":{"id":"s1","userId":"u1","username":"admin","displayName":"Admin"}}`))

		case r.Method == http.MethodGet && r.URL.Path == "/v1/auth/csrf":
			if r.Header.Get("Cookie") != "nexus_session=sess_logged_in_123" {
				http.Error(w, `{"error":{"code":"UNAUTHORIZED","message":"need session"}}`, http.StatusUnauthorized)
				return
			}
			csrfCalls.Add(1)
			_, _ = w.Write([]byte(`{"ok":true,"csrf_token":"csrf_fresh_abc"}`))

		case r.Method == http.MethodGet && r.URL.Path == "/v1/auth/session":
			if r.Header.Get("Cookie") != "nexus_session=sess_logged_in_123" {
				http.Error(w, `{"error":{"code":"UNAUTHORIZED","message":"need session"}}`, http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true,"session":{"id":"s1","username":"admin","csrf_token":"csrf_from_session"}}`))

		case r.Method == http.MethodPost && r.URL.Path == "/v1/auth/logout":
			if r.Header.Get("Cookie") != "nexus_session=sess_logged_in_123" ||
				r.Header.Get("X-CSRF-Token") != "csrf_from_session" ||
				r.Header.Get("Origin") == "" {
				http.Error(w, `{"error":{"code":"CSRF_FAILED","message":"csrf or origin missing"}}`, http.StatusForbidden)
				return
			}
			logoutCalled.Store(true)
			_, _ = w.Write([]byte(`{"ok":true}`))

		case r.Method == http.MethodGet && r.URL.Path == "/v1/settings/mcp-token":
			if r.Header.Get("Cookie") != "nexus_session=sess_logged_in_123" {
				http.Error(w, `{"error":{"code":"UNAUTHORIZED","message":"need session"}}`, http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true,"token":"` + currentToken + `"}`))

		case r.Method == http.MethodPost && r.URL.Path == "/v1/settings/mcp-token/reset":
			if r.Header.Get("Cookie") != "nexus_session=sess_logged_in_123" ||
				r.Header.Get("X-CSRF-Token") != "csrf_from_session" {
				http.Error(w, `{"error":{"code":"CSRF_FAILED","message":"bad csrf"}}`, http.StatusForbidden)
				return
			}
			currentToken = "nd_mcp_rotated_token"
			_, _ = w.Write([]byte(`{"ok":true,"token":"` + currentToken + `"}`))

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c, err := New(Options{BaseURL: srv.URL, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	ctx := context.Background()

	// Missing cookie error path.
	if _, err := c.Login(ctx, "no-cookie", "pw", false); err == nil {
		t.Fatal("Login without Set-Cookie should fail")
	}

	// Successful login -> extracts cookie + fetches CSRF.
	loginRes, err := c.Login(ctx, "admin", "secret", true)
	if err != nil {
		t.Fatalf("Login() error = %v", err)
	}
	if loginRes.SessionToken != "sess_logged_in_123" {
		t.Errorf("SessionToken = %q, want sess_logged_in_123", loginRes.SessionToken)
	}
	if loginRes.CSRFToken != "csrf_fresh_abc" {
		t.Errorf("CSRFToken = %q, want csrf_fresh_abc", loginRes.CSRFToken)
	}
	if loginRes.Session.Username != "admin" {
		t.Errorf("Session.Username = %q, want admin", loginRes.Session.Username)
	}
	if csrfCalls.Load() != 1 {
		t.Errorf("csrfCalls = %d, want 1", csrfCalls.Load())
	}

	// GET /v1/auth/session refreshes cached CSRF token.
	sess, err := c.Session(ctx)
	if err != nil {
		t.Fatalf("Session() error = %v", err)
	}
	if sess.CSRFToken != "csrf_from_session" {
		t.Errorf("Session().CSRFToken = %q, want csrf_from_session", sess.CSRFToken)
	}

	// GET & POST /v1/settings/mcp-token
	tok, err := c.GetMCPToken(ctx)
	if err != nil || tok != "nd_mcp_initial_token" {
		t.Fatalf("GetMCPToken() = (%q, %v), want nd_mcp_initial_token", tok, err)
	}
	newTok, err := c.ResetMCPToken(ctx)
	if err != nil || newTok != "nd_mcp_rotated_token" {
		t.Fatalf("ResetMCPToken() = (%q, %v), want nd_mcp_rotated_token", newTok, err)
	}

	// Logout with CSRF.
	if err := c.Logout(ctx); err != nil {
		t.Fatalf("Logout() error = %v", err)
	}
	if !logoutCalled.Load() {
		t.Error("expected /v1/auth/logout to be called")
	}
}

func TestCSRFAutoFetchAndStaleRefreshRetry(t *testing.T) {
	var csrfFetches atomic.Int32
	var patchAttempts atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/auth/csrf":
			n := csrfFetches.Add(1)
			tok := "csrf_v1"
			if n >= 2 {
				tok = "csrf_v2"
			}
			_, _ = w.Write([]byte(`{"ok":true,"csrf_token":"` + tok + `"}`))

		case r.Method == http.MethodPatch && r.URL.Path == "/v1/runtime/nodes/node_1":
			attempt := patchAttempts.Add(1)
			gotCSRF := r.Header.Get("X-CSRF-Token")
			if r.Header.Get("Origin") == "" {
				http.Error(w, `{"error":{"code":"CSRF_FAILED","message":"missing origin"}}`, http.StatusForbidden)
				return
			}
			// Simulate stale token failure on first stale-test request, succeed with csrf_v2.
			if gotCSRF == "csrf_stale" {
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"error":{"code":"CSRF_FAILED","message":"stale csrf token"}}`))
				return
			}
			if gotCSRF != "csrf_v1" && gotCSRF != "csrf_v2" {
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"error":{"code":"CSRF_FAILED","message":"unexpected csrf"}}`))
				return
			}
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			name, _ := body["name"].(string)
			_, _ = w.Write([]byte(`{"ok":true,"node":{"id":"node_1","name":"` + name + `","online":1,"enabled":1,"attempt":` + jsonNumber(attempt) + `}}`))

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	ctx := context.Background()

	t.Run("auto-fetches CSRF when empty", func(t *testing.T) {
		csrfFetches.Store(0)
		patchAttempts.Store(0)

		c, err := New(Options{
			BaseURL:    srv.URL,
			Session:    "sess_csrf",
			HTTPClient: srv.Client(),
		})
		if err != nil {
			t.Fatalf("New() error = %v", err)
		}

		newName := "AutoCSRF-Node"
		node, err := c.UpdateNode(ctx, "node_1", &newName, nil)
		if err != nil {
			t.Fatalf("UpdateNode() error = %v", err)
		}
		if node.Name != "AutoCSRF-Node" {
			t.Errorf("node.Name = %q, want AutoCSRF-Node", node.Name)
		}
		if csrfFetches.Load() != 1 {
			t.Errorf("csrfFetches = %d, want 1", csrfFetches.Load())
		}
		if patchAttempts.Load() != 1 {
			t.Errorf("patchAttempts = %d, want 1", patchAttempts.Load())
		}
	})

	t.Run("refreshes stale CSRF on 403 CSRF_FAILED and retries once", func(t *testing.T) {
		csrfFetches.Store(1) // next fetch returns csrf_v2
		patchAttempts.Store(0)

		c, err := New(Options{
			BaseURL:    srv.URL,
			Session:    "sess_csrf",
			CSRFToken:  "csrf_stale",
			HTTPClient: srv.Client(),
		})
		if err != nil {
			t.Fatalf("New() error = %v", err)
		}

		newName := "Retried-Node"
		enabled := false
		node, err := c.UpdateNode(ctx, "node_1", &newName, &enabled)
		if err != nil {
			t.Fatalf("UpdateNode() with stale CSRF error = %v", err)
		}
		if node.Name != "Retried-Node" {
			t.Errorf("node.Name = %q, want Retried-Node", node.Name)
		}
		if patchAttempts.Load() != 2 {
			t.Errorf("patchAttempts = %d, want 2 (1 failed + 1 retried)", patchAttempts.Load())
		}
		if csrfFetches.Load() != 2 {
			t.Errorf("csrfFetches = %d, want 2 (1 refresh after 403)", csrfFetches.Load())
		}
	})
}

func jsonNumber(n int32) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func TestNodesCRUDAndRuntimeProxy(t *testing.T) {
	var deletedID string
	var lastPatch map[string]any
	var lastRuntimeMethod, lastRuntimePath string
	var lastRuntimeBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/runtime/nodes":
			// Mix numeric 0/1 (SQLite) and boolean true/false, plus public_id fallback.
			_, _ = w.Write([]byte(`{
				"ok": true,
				"nodes": [
					{"id":"node_sqlite_on","name":"MacBook","online":1,"enabled":1,"os":"darwin","arch":"arm64","capabilities":["bash","fs"]},
					{"public_id":"node_sqlite_off","name":"LinuxBox","online":0,"enabled":0,"os":"linux"},
					{"id":"node_bool","name":"WinBox","online":true,"enabled":false}
				]
			}`))

		case r.Method == http.MethodGet && r.URL.Path == "/v1/runtime/nodes/node_sqlite_on":
			_, _ = w.Write([]byte(`{"ok":true,"node":{"id":"node_sqlite_on","name":"MacBook","online":1,"enabled":1}}`))

		case r.Method == http.MethodPatch && r.URL.Path == "/v1/runtime/nodes/node_sqlite_on":
			if r.Header.Get("X-CSRF-Token") != "csrf_nodes" {
				http.Error(w, `{"error":{"code":"CSRF_FAILED","message":"bad csrf"}}`, http.StatusForbidden)
				return
			}
			lastPatch = map[string]any{}
			_ = json.NewDecoder(r.Body).Decode(&lastPatch)
			_, _ = w.Write([]byte(`{"ok":true,"node":{"id":"node_sqlite_on","name":"RenamedMac","online":1,"enabled":0}}`))

		case r.Method == http.MethodDelete && r.URL.Path == "/v1/runtime/nodes/node_sqlite_off":
			if r.Header.Get("X-CSRF-Token") != "csrf_nodes" {
				http.Error(w, `{"error":{"code":"CSRF_FAILED","message":"bad csrf"}}`, http.StatusForbidden)
				return
			}
			deletedID = "node_sqlite_off"
			_, _ = w.Write([]byte(`{"ok":true}`))

		case r.Method == http.MethodPost && r.URL.Path == "/v1/runtime/nodes/pairing-codes":
			_, _ = w.Write([]byte(`{"ok":true,"pairing":{"code":"PAIR-9988","expires_at":"2026-12-07T22:00:00Z"}}`))

		case r.Method == http.MethodGet && r.URL.Path == "/v1/runtime/nodes/node_sqlite_on/overview":
			_, _ = w.Write([]byte(`{"ok":true,"cpu_percent":12.5}`))

		case r.Method == http.MethodGet && r.URL.Path == "/v1/runtime/nodes/node_sqlite_on/diagnostics":
			_, _ = w.Write([]byte(`{"ok":true,"ws_connected":true}`))

		case strings.HasPrefix(r.URL.Path, "/v1/runtime/nodes/node_sqlite_on/custom/"):
			lastRuntimeMethod = r.Method
			lastRuntimePath = r.URL.Path
			lastRuntimeBody = nil
			if r.Body != nil {
				var m map[string]any
				if json.NewDecoder(r.Body).Decode(&m) == nil {
					lastRuntimeBody = m
				}
			}
			_, _ = w.Write([]byte(`{"ok":true,"proxied":true}`))

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c, err := New(Options{
		BaseURL:    srv.URL,
		Session:    "sess_nodes",
		CSRFToken:  "csrf_nodes",
		HTTPClient: srv.Client(),
	})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	ctx := context.Background()

	nodes, err := c.ListNodes(ctx)
	if err != nil {
		t.Fatalf("ListNodes() error = %v", err)
	}
	if len(nodes) != 3 {
		t.Fatalf("len(nodes) = %d, want 3", len(nodes))
	}
	if !nodes[0].Online || !nodes[0].Enabled || nodes[0].EffectiveID() != "node_sqlite_on" {
		t.Errorf("nodes[0] = %+v, want online=true enabled=true id=node_sqlite_on", nodes[0])
	}
	if nodes[1].Online || nodes[1].Enabled || nodes[1].EffectiveID() != "node_sqlite_off" {
		t.Errorf("nodes[1] = %+v, want online=false enabled=false effectiveID=node_sqlite_off", nodes[1])
	}
	if !nodes[2].Online || nodes[2].Enabled {
		t.Errorf("nodes[2] = %+v, want online=true enabled=false", nodes[2])
	}
	if len(nodes[0].Extra) == 0 {
		t.Error("expected Node.Extra to preserve raw JSON")
	}

	got, err := c.GetNode(ctx, "node_sqlite_on")
	if err != nil || got.Name != "MacBook" {
		t.Fatalf("GetNode() = (%+v, %v), want MacBook", got, err)
	}

	renamed := "RenamedMac"
	disabled := false
	updated, err := c.UpdateNode(ctx, "node_sqlite_on", &renamed, &disabled)
	if err != nil {
		t.Fatalf("UpdateNode() error = %v", err)
	}
	if updated.Name != "RenamedMac" || updated.Enabled {
		t.Errorf("updated = %+v, want Name=RenamedMac Enabled=false", updated)
	}
	if lastPatch["name"] != "RenamedMac" || lastPatch["enabled"] != false {
		t.Errorf("PATCH payload = %+v", lastPatch)
	}

	if err := c.DeleteNode(ctx, "node_sqlite_off"); err != nil {
		t.Fatalf("DeleteNode() error = %v", err)
	}
	if deletedID != "node_sqlite_off" {
		t.Errorf("deletedID = %q, want node_sqlite_off", deletedID)
	}

	pairing, err := c.CreatePairingCode(ctx)
	if err != nil {
		t.Fatalf("CreatePairingCode() error = %v", err)
	}
	if pairing.Code != "PAIR-9988" || pairing.ExpiresAt == "" {
		t.Errorf("pairing = %+v", pairing)
	}

	ov, err := c.NodeOverview(ctx, "node_sqlite_on")
	if err != nil || !strings.Contains(string(ov), `"cpu_percent":12.5`) {
		t.Errorf("NodeOverview() = (%s, %v)", string(ov), err)
	}

	diag, err := c.NodeDiagnostics(ctx, "node_sqlite_on")
	if err != nil || !strings.Contains(string(diag), `"ws_connected":true`) {
		t.Errorf("NodeDiagnostics() = (%s, %v)", string(diag), err)
	}

	// Runtime proxy: empty subpath error
	if _, err := c.NodeRuntime(ctx, "node_sqlite_on", "GET", "   ", nil); err == nil {
		t.Error("NodeRuntime with empty subpath should return error")
	}
	// Runtime proxy: POST with leading slash trimmed
	rt, err := c.NodeRuntime(ctx, "node_sqlite_on", "post", "/custom/ping", map[string]any{"k": "v"})
	if err != nil || !strings.Contains(string(rt), `"proxied":true`) {
		t.Fatalf("NodeRuntime(POST) = (%s, %v)", string(rt), err)
	}
	if lastRuntimeMethod != http.MethodPost || lastRuntimePath != "/v1/runtime/nodes/node_sqlite_on/custom/ping" || lastRuntimeBody["k"] != "v" {
		t.Errorf("runtime proxy captured method=%q path=%q body=%+v", lastRuntimeMethod, lastRuntimePath, lastRuntimeBody)
	}
	// Runtime proxy: empty method defaults to GET
	if _, err := c.NodeRuntime(ctx, "node_sqlite_on", "", "custom/info", nil); err != nil {
		t.Fatalf("NodeRuntime(default GET) error = %v", err)
	}
	if lastRuntimeMethod != http.MethodGet {
		t.Errorf("default runtime method = %q, want GET", lastRuntimeMethod)
	}
}

func TestToolPolicyEndpoints(t *testing.T) {
	var actions []map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/settings/tools" {
			http.NotFound(w, r)
			return
		}
		if r.Method == http.MethodGet {
			_, _ = w.Write([]byte(`{
				"active_profile":"default",
				"profiles":["default","minimal"],
				"tools":[{"name":"bash","source":"node","nodes":["node_1"],"available":true,"enabled":true}]
			}`))
			return
		}
		if r.Method == http.MethodPost {
			if r.Header.Get("X-CSRF-Token") != "csrf_tp" {
				http.Error(w, `{"error":{"code":"CSRF_FAILED","message":"bad csrf"}}`, http.StatusForbidden)
				return
			}
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			actions = append(actions, body)
			profile := "default"
			if body["action"] == "activate" {
				profile, _ = body["name"].(string)
			}
			_, _ = w.Write([]byte(`{
				"active_profile":"` + profile + `",
				"profiles":["default","minimal","saved_prof"],
				"tools":[{"name":"bash","source":"node","nodes":["node_1"],"available":true,"enabled":false}]
			}`))
			return
		}
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}))
	defer srv.Close()

	c, err := New(Options{
		BaseURL:    srv.URL,
		Session:    "sess_tp",
		CSRFToken:  "csrf_tp",
		HTTPClient: srv.Client(),
	})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	ctx := context.Background()

	view, err := c.GetToolPolicy(ctx)
	if err != nil {
		t.Fatalf("GetToolPolicy() error = %v", err)
	}
	if view.ActiveProfile != "default" || len(view.Tools) != 1 || !view.Tools[0].Enabled {
		t.Errorf("GetToolPolicy() = %+v", view)
	}

	view, err = c.ToggleToolPolicy(ctx, "bash", false)
	if err != nil || view.Tools[0].Enabled {
		t.Fatalf("ToggleToolPolicy() = (%+v, %v)", view, err)
	}

	view, err = c.SaveToolProfile(ctx, "saved_prof", true)
	if err != nil || len(view.Profiles) != 3 {
		t.Fatalf("SaveToolProfile() = (%+v, %v)", view, err)
	}

	view, err = c.ActivateToolProfile(ctx, "minimal")
	if err != nil || view.ActiveProfile != "minimal" {
		t.Fatalf("ActivateToolProfile() = (%+v, %v)", view, err)
	}

	if len(actions) != 3 {
		t.Fatalf("recorded %d POST actions, want 3", len(actions))
	}
	if actions[0]["action"] != "toggle" || actions[0]["name"] != "bash" || actions[0]["enabled"] != false {
		t.Errorf("toggle payload = %+v", actions[0])
	}
	if actions[1]["action"] != "save" || actions[1]["name"] != "saved_prof" || actions[1]["replace"] != true {
		t.Errorf("save payload = %+v", actions[1])
	}
	if actions[2]["action"] != "activate" || actions[2]["name"] != "minimal" {
		t.Errorf("activate payload = %+v", actions[2])
	}
}

func TestMCPEndpointsAuthAndErrorHandling(t *testing.T) {
	var mu sync.Mutex
	var recordedPaths []string
	var recordedAuth []string
	var recordedCookies []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		recordedPaths = append(recordedPaths, r.URL.Path)
		recordedAuth = append(recordedAuth, r.Header.Get("Authorization"))
		recordedCookies = append(recordedCookies, r.Header.Get("Cookie"))
		mu.Unlock()

		var rpcReq struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      any             `json:"id"`
			Method  string          `json:"method"`
			Params  json.RawMessage `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&rpcReq); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}

		// Simulate 401 with JSON-RPC error envelope when no auth provided.
		if r.Header.Get("Authorization") == "" && r.Header.Get("Cookie") == "" {
			w.Header().Set("X-Request-Id", "req-mcp-401")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"error":{"code":-32001,"message":"invalid bearer token"}}`))
			return
		}

		switch rpcReq.Method {
		case "initialize":
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","serverInfo":{"name":"nexusdock"}}}`))

		case "ping":
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{}}`))

		case "tools/list":
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":3,"result":{"tools":[
				{"name":"bash","description":"Run shell","nodeTool":true,"inputSchema":{"type":"object","properties":{"node_id":{"type":"string","enum":["node_a","node_b"]},"cmd":{"type":"string"}}}},
				{"name":"recall_search","description":"Search recall","inputSchema":{"type":"object","properties":{"query":{"type":"string"}}}}
			]}}`))

		case "tools/call":
			var p struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			}
			_ = json.Unmarshal(rpcReq.Params, &p)
			switch p.Name {
			case "ok_tool":
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":4,"result":{"content":[{"type":"text","text":"hello world"}],"structuredContent":{"ok":true,"path":"` + r.URL.Path + `"}}}`))
			case "err_tool":
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":5,"result":{"isError":true,"content":[{"type":"text","text":"permission denied"}]}}`))
			case "rpc_err_tool":
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":6,"error":{"code":-32601,"message":"method not found"}}`))
			default:
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":7,"result":{"content":[{"type":"text","text":"ok"}]}}`))
			}

		default:
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":99,"error":{"code":-32601,"message":"unknown method"}}`))
		}
	}))
	defer srv.Close()

	ctx := context.Background()

	// 1. Bearer auth takes precedence over Session on MCP endpoints.
	bearerClient, err := New(Options{
		BaseURL:    srv.URL,
		Token:      "tok_bearer_1",
		Session:    "sess_ignored_when_token_set",
		HTTPClient: srv.Client(),
	})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}

	initRes, err := bearerClient.MCPInitialize(ctx, MCPOptions{})
	if err != nil || !strings.Contains(string(initRes), `"protocolVersion":"2025-03-26"`) {
		t.Fatalf("MCPInitialize() = (%s, %v)", string(initRes), err)
	}

	if err := bearerClient.MCPPing(ctx, MCPOptions{Manual: true}); err != nil {
		t.Fatalf("MCPPing(/mcp/manual) error = %v", err)
	}

	tools, err := bearerClient.ListTools(ctx, MCPOptions{Manual: true, PinnedNodeID: "node_pinned_1"})
	if err != nil {
		t.Fatalf("ListTools() error = %v", err)
	}
	if len(tools) != 2 {
		t.Fatalf("len(tools) = %d, want 2", len(tools))
	}
	if !ToolRequiresNodeID(tools[0]) {
		t.Error("ToolRequiresNodeID(bash) = false, want true")
	}
	if ToolRequiresNodeID(tools[1]) {
		t.Error("ToolRequiresNodeID(recall_search) = true, want false")
	}
	providers := ToolProviderNodes(tools[0])
	if len(providers) != 2 || providers[0] != "node_a" || providers[1] != "node_b" {
		t.Errorf("ToolProviderNodes(bash) = %v, want [node_a node_b]", providers)
	}
	if got := ToolProviderNodes(tools[1]); got != nil {
		t.Errorf("ToolProviderNodes(recall_search) = %v, want nil", got)
	}

	// tools/call success on pinned node endpoint
	callRes, err := bearerClient.CallTool(ctx, "ok_tool", nil, MCPOptions{Manual: true, PinnedNodeID: "node_pinned_1"})
	if err != nil {
		t.Fatalf("CallTool(ok_tool) error = %v", err)
	}
	if callRes.IsError {
		t.Error("ok_tool returned IsError=true")
	}
	if !strings.Contains(string(callRes.StructuredContent), `"/mcp/manual/nodes/node_pinned_1"`) {
		t.Errorf("StructuredContent = %s, want pinned path", string(callRes.StructuredContent))
	}

	// tools/call returning isError: true
	errToolRes, err := bearerClient.CallTool(ctx, "err_tool", map[string]any{}, MCPOptions{})
	if err != nil {
		t.Fatalf("CallTool(err_tool) unexpected transport error = %v", err)
	}
	if !errToolRes.IsError {
		t.Error("expected err_tool IsError=true")
	}
	if errToolRes.ErrorText() != "permission denied" {
		t.Errorf("ErrorText() = %q, want %q", errToolRes.ErrorText(), "permission denied")
	}

	// HTTP 200 with JSON-RPC error object
	_, err = bearerClient.CallTool(ctx, "rpc_err_tool", map[string]any{}, MCPOptions{})
	var rpcErr *JSONRPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != -32601 || rpcErr.Message != "method not found" {
		t.Errorf("CallTool(rpc_err_tool) err = %v, want *JSONRPCError -32601", err)
	}

	// 2. Session auth fallback when Token is empty.
	sessionClient, _ := New(Options{
		BaseURL:    srv.URL,
		Session:    "sess_mcp_fallback",
		HTTPClient: srv.Client(),
	})
	if err := sessionClient.MCPPing(ctx, MCPOptions{}); err != nil {
		t.Fatalf("MCPPing with session fallback error = %v", err)
	}

	// 3. HTTP 401 JSON-RPC error envelope -> *APIError
	noAuthClient, _ := New(Options{
		BaseURL:    srv.URL,
		HTTPClient: srv.Client(),
	})
	_, err = noAuthClient.MCPInitialize(ctx, MCPOptions{})
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Status != 401 || apiErr.Code != "RPC_-32001" || apiErr.Message != "invalid bearer token" || apiErr.RequestID != "req-mcp-401" {
		t.Errorf("no-auth MCPInitialize err = %v, want 401 RPC_-32001", err)
	}

	// Verify captured paths and auth headers.
	mu.Lock()
	defer mu.Unlock()
	if recordedPaths[0] != "/mcp" || recordedPaths[1] != "/mcp/manual" || recordedPaths[2] != "/mcp/manual/nodes/node_pinned_1" {
		t.Errorf("recordedPaths = %v", recordedPaths)
	}
	if recordedAuth[0] != "Bearer tok_bearer_1" || recordedCookies[0] != "" {
		t.Errorf("bearer request auth=%q cookie=%q, want Bearer only", recordedAuth[0], recordedCookies[0])
	}
	// Session fallback was the second-to-last request.
	sessIdx := len(recordedPaths) - 2
	if recordedAuth[sessIdx] != "" || recordedCookies[sessIdx] != "nexus_session=sess_mcp_fallback" {
		t.Errorf("session fallback auth=%q cookie=%q", recordedAuth[sessIdx], recordedCookies[sessIdx])
	}
}

func TestResolveNodeID(t *testing.T) {
	var contextCalls atomic.Int32
	var nodesPayload string
	var contextIsError bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		contextCalls.Add(1)
		if contextIsError {
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"context unavailable"}]}}`))
			return
		}
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"nodes":` + nodesPayload + `}}}`))
	}))
	defer srv.Close()

	c, err := New(Options{
		BaseURL:    srv.URL,
		Token:      "tok_resolve",
		HTTPClient: srv.Client(),
	})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	ctx := context.Background()

	t.Run("explicit node_id short-circuits without RPC", func(t *testing.T) {
		contextCalls.Store(0)
		id, err := c.ResolveNodeID(ctx, "node_explicit_123", "node_default", "bash")
		if err != nil || id != "node_explicit_123" {
			t.Fatalf("ResolveNodeID = (%q, %v), want node_explicit_123", id, err)
		}
		if contextCalls.Load() != 0 {
			t.Errorf("contextCalls = %d, want 0", contextCalls.Load())
		}
	})

	t.Run("defaultNode with node_ prefix short-circuits without RPC", func(t *testing.T) {
		contextCalls.Store(0)
		id, err := c.ResolveNodeID(ctx, "", "node_default_456", "")
		if err != nil || id != "node_default_456" {
			t.Fatalf("ResolveNodeID = (%q, %v), want node_default_456", id, err)
		}
		if contextCalls.Load() != 0 {
			t.Errorf("contextCalls = %d, want 0", contextCalls.Load())
		}
	})

	t.Run("human name match is case-insensitive", func(t *testing.T) {
		contextIsError = false
		nodesPayload = `[
			{"node_id":"node_mac_1","name":"MacBook-Pro","online":true,"capabilities":["bash","fs"]},
			{"node_id":"node_lin_2","name":"Linux-Server","online":true,"capabilities":["bash"]}
		]`
		id, err := c.ResolveNodeID(ctx, "macbook-pro", "", "")
		if err != nil || id != "node_mac_1" {
			t.Fatalf("ResolveNodeID(macbook-pro) = (%q, %v), want node_mac_1", id, err)
		}
	})

	t.Run("single online node auto-select ignores offline nodes", func(t *testing.T) {
		contextIsError = false
		nodesPayload = `[
			{"node_id":"node_off_1","name":"OfflineMac","online":false,"capabilities":["bash"]},
			{"node_id":"node_on_1","name":"OnlineMac","online":true,"capabilities":["bash"]}
		]`
		id, err := c.ResolveNodeID(ctx, "", "", "")
		if err != nil || id != "node_on_1" {
			t.Fatalf("ResolveNodeID(single online) = (%q, %v), want node_on_1", id, err)
		}
	})

	t.Run("capability filtering narrows multiple online nodes", func(t *testing.T) {
		contextIsError = false
		nodesPayload = `[
			{"node_id":"node_1","name":"Mac1","online":true,"capabilities":["bash","fs"]},
			{"node_id":"node_2","name":"GPUBox","online":true,"capabilities":["bash","gpu"]}
		]`
		id, err := c.ResolveNodeID(ctx, "", "", "gpu")
		if err != nil || id != "node_2" {
			t.Fatalf("ResolveNodeID(cap=gpu) = (%q, %v), want node_2", id, err)
		}

		// Missing capability returns clear error.
		if _, err := c.ResolveNodeID(ctx, "", "", "quantum"); err == nil || !strings.Contains(err.Error(), `capability "quantum"`) {
			t.Errorf("ResolveNodeID(missing cap) err = %v, want capability error", err)
		}
	})

	t.Run("multi-node ambiguity returns error listing nodes", func(t *testing.T) {
		contextIsError = false
		nodesPayload = `[
			{"node_id":"node_1","name":"Mac1","online":true,"capabilities":["bash"]},
			{"node_id":"node_2","name":"Mac2","online":true,"capabilities":["bash"]}
		]`
		_, err := c.ResolveNodeID(ctx, "", "", "bash")
		if err == nil {
			t.Fatal("expected ambiguity error, got nil")
		}
		if !strings.Contains(err.Error(), "node_1 (Mac1)") || !strings.Contains(err.Error(), "node_2 (Mac2)") {
			t.Errorf("ambiguity error = %q, want both node IDs and names", err.Error())
		}
	})

	t.Run("no online nodes returns error", func(t *testing.T) {
		contextIsError = false
		nodesPayload = `[{"node_id":"node_off","name":"Offline","online":false}]`
		if _, err := c.ResolveNodeID(ctx, "", "", ""); err == nil || !strings.Contains(err.Error(), "no online") {
			t.Errorf("no-online error = %v, want no online error", err)
		}
	})

	t.Run("agentdock_context isError returns error when auto-resolving, but passes through explicit name", func(t *testing.T) {
		contextIsError = true
		if _, err := c.ResolveNodeID(ctx, "", "", ""); err == nil || !strings.Contains(err.Error(), "context unavailable") {
			t.Errorf("auto-resolve on isError = %v, want context unavailable", err)
		}
		id, err := c.ResolveNodeID(ctx, "MyNamedNode", "", "")
		if err != nil || id != "MyNamedNode" {
			t.Errorf("explicit name on isError = (%q, %v), want passthrough MyNamedNode", id, err)
		}
	})
}

func TestUnwrapJSONAndUnwrapTextAndErrorText(t *testing.T) {
	t.Run("nil receiver", func(t *testing.T) {
		var r *MCPToolCallResult
		if got := string(r.UnwrapJSON()); got != "null" {
			t.Errorf("nil.UnwrapJSON() = %q, want null", got)
		}
		if got := r.UnwrapText(); got != "" {
			t.Errorf("nil.UnwrapText() = %q, want empty", got)
		}
		if got := r.ErrorText(); got != "empty tool result" {
			t.Errorf("nil.ErrorText() = %q, want empty tool result", got)
		}
	})

	t.Run("structuredContent takes precedence in UnwrapJSON", func(t *testing.T) {
		r := &MCPToolCallResult{
			Content:           []MCPContentBlock{{Type: "text", Text: `{"ignored":true}`}},
			StructuredContent: json.RawMessage(`{"answer":42}`),
		}
		if got := string(r.UnwrapJSON()); got != `{"answer":42}` {
			t.Errorf("UnwrapJSON() = %s, want {\"answer\":42}", got)
		}
		// Single text block still returned directly by UnwrapText.
		if got := r.UnwrapText(); got != `{"ignored":true}` {
			t.Errorf("UnwrapText() = %q, want single text block", got)
		}
	})

	t.Run("null structuredContent falls back to valid JSON text block", func(t *testing.T) {
		r := &MCPToolCallResult{
			Content:           []MCPContentBlock{{Type: "text", Text: "  {\"k\":\"v\"}  "}},
			StructuredContent: json.RawMessage("null"),
		}
		if got := string(r.UnwrapJSON()); got != `{"k":"v"}` {
			t.Errorf("UnwrapJSON() = %s, want {\"k\":\"v\"}", got)
		}
	})

	t.Run("plain text single block marshals full result in UnwrapJSON and returns raw text in UnwrapText", func(t *testing.T) {
		r := &MCPToolCallResult{
			Content: []MCPContentBlock{{Type: "text", Text: "just plain text"}},
		}
		gotJSON := string(r.UnwrapJSON())
		if !strings.Contains(gotJSON, `"just plain text"`) || !strings.Contains(gotJSON, `"content"`) {
			t.Errorf("UnwrapJSON() = %s, want marshaled full result", gotJSON)
		}
		if got := r.UnwrapText(); got != "just plain text" {
			t.Errorf("UnwrapText() = %q, want just plain text", got)
		}
	})

	t.Run("structuredContent with no content blocks formats indented JSON in UnwrapText", func(t *testing.T) {
		r := &MCPToolCallResult{
			StructuredContent: json.RawMessage(`{"a":1,"b":2}`),
		}
		got := r.UnwrapText()
		if !strings.Contains(got, "\n") || !strings.Contains(got, `"a": 1`) {
			t.Errorf("UnwrapText() = %q, want indented JSON", got)
		}
		if errTxt := r.ErrorText(); errTxt != `{"a":1,"b":2}` {
			t.Errorf("ErrorText() = %q, want structuredContent string", errTxt)
		}
	})

	t.Run("multiple text blocks joined in UnwrapText and ErrorText", func(t *testing.T) {
		r := &MCPToolCallResult{
			Content: []MCPContentBlock{
				{Type: "text", Text: "line 1"},
				{Type: "image", Data: "base64...", MimeType: "image/png"},
				{Type: "text", Text: "line 2"},
			},
		}
		if got := r.UnwrapText(); got != "line 1\nline 2" {
			t.Errorf("UnwrapText() = %q, want line 1\\nline 2", got)
		}
		if got := r.ErrorText(); got != "line 1\nline 2" {
			t.Errorf("ErrorText() = %q, want line 1\\nline 2", got)
		}
	})

	t.Run("non-text only block falls back to indented result JSON and default error text", func(t *testing.T) {
		r := &MCPToolCallResult{
			Content: []MCPContentBlock{{Type: "image", Data: "abc", MimeType: "image/png"}},
		}
		got := r.UnwrapText()
		if !strings.Contains(got, `"mimeType": "image/png"`) {
			t.Errorf("UnwrapText() = %q, want indented JSON with mimeType", got)
		}
		if errTxt := r.ErrorText(); errTxt != "tool call returned error" {
			t.Errorf("ErrorText() = %q, want default error message", errTxt)
		}
	})
}

func TestConcurrentMCPPingRaceSafety(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{}}`))
	}))
	defer srv.Close()

	c, err := New(Options{
		BaseURL:    srv.URL,
		Token:      "tok_race",
		Timeout:    5 * time.Second,
		HTTPClient: srv.Client(),
	})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}

	var wg sync.WaitGroup
	errs := make(chan error, 16)
	for range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := c.MCPPing(context.Background(), MCPOptions{}); err != nil {
				errs <- err
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Errorf("concurrent MCPPing error: %v", err)
	}
}

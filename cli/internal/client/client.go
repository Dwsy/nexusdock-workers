package client

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	SessionCookieName = "nexus_session"
	UserAgent         = "nexusdock-cli/0.1.0"
)

// Options configures a NexusDock Workers API/MCP client.
type Options struct {
	BaseURL    string
	Token      string
	Session    string
	CSRFToken  string
	Timeout    time.Duration
	HTTPClient *http.Client
}

// Client talks to both the NexusDock Workers control-plane HTTP API (/v1/*)
// and its stateless MCP JSON-RPC 2.0 endpoints (/mcp, /mcp/manual).
type Client struct {
	baseURL    string
	token      string
	session    string
	csrfMu     sync.Mutex
	csrfToken  string
	httpClient *http.Client
	rpcSeq     uint64
	rpcMu      sync.Mutex
}

// New constructs a Client.
func New(opts Options) (*Client, error) {
	baseURL := strings.TrimRight(strings.TrimSpace(opts.BaseURL), "/")
	if baseURL == "" {
		return nil, errors.New("base URL is required (set --url, NEXUS_URL, or run `nexusdock-cli config set --url ...`)")
	}
	u, err := url.Parse(baseURL)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil, fmt.Errorf("invalid base URL %q", opts.BaseURL)
	}
	hc := opts.HTTPClient
	if hc == nil {
		timeout := opts.Timeout
		if timeout <= 0 {
			timeout = 30 * time.Second
		}
		hc = &http.Client{Timeout: timeout}
	}
	return &Client{
		baseURL:    baseURL,
		token:      strings.TrimSpace(opts.Token),
		session:    strings.TrimSpace(opts.Session),
		csrfToken:  strings.TrimSpace(opts.CSRFToken),
		httpClient: hc,
	}, nil
}

// BaseURL returns the normalized base URL.
func (c *Client) BaseURL() string { return c.baseURL }

// HasToken reports whether an MCP Bearer token is configured.
func (c *Client) HasToken() bool { return c.token != "" }

// HasSession reports whether an admin session cookie is configured.
func (c *Client) HasSession() bool { return c.session != "" }

// SetSession updates the in-memory admin session and optional CSRF token.
func (c *Client) SetSession(session, csrf string) {
	c.csrfMu.Lock()
	defer c.csrfMu.Unlock()
	c.session = strings.TrimSpace(session)
	c.csrfToken = strings.TrimSpace(csrf)
}

// SetToken updates the in-memory MCP bearer token.
func (c *Client) SetToken(token string) {
	c.token = strings.TrimSpace(token)
}

func (c *Client) getCSRF(ctx context.Context) (string, error) {
	c.csrfMu.Lock()
	tok := c.csrfToken
	c.csrfMu.Unlock()
	if tok != "" {
		return tok, nil
	}
	var out struct {
		OK        bool   `json:"ok"`
		CSRFToken string `json:"csrf_token"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/v1/auth/csrf", nil, &out, false, true); err != nil {
		return "", err
	}
	c.csrfMu.Lock()
	c.csrfToken = out.CSRFToken
	c.csrfMu.Unlock()
	return out.CSRFToken, nil
}

func (c *Client) doJSON(ctx context.Context, method, path string, reqBody any, respOut any, needsCSRF bool, useSession bool) error {
	var bodyBytes []byte
	if reqBody != nil {
		var err error
		bodyBytes, err = json.Marshal(reqBody)
		if err != nil {
			return fmt.Errorf("encode request body: %w", err)
		}
	}

	attempt := func(csrf string) (*http.Response, []byte, error) {
		var r io.Reader
		if len(bodyBytes) > 0 {
			r = bytes.NewReader(bodyBytes)
		}
		req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, r)
		if err != nil {
			return nil, nil, err
		}
		req.Header.Set("User-Agent", UserAgent)
		req.Header.Set("Accept", "application/json")
		if len(bodyBytes) > 0 {
			req.Header.Set("Content-Type", "application/json")
		}
		if useSession && c.session != "" {
			req.Header.Set("Cookie", SessionCookieName+"="+c.session)
		} else if !useSession && c.token != "" {
			req.Header.Set("Authorization", "Bearer "+c.token)
		} else if c.session != "" {
			req.Header.Set("Cookie", SessionCookieName+"="+c.session)
		}
		if needsCSRF {
			if csrf != "" {
				req.Header.Set("X-CSRF-Token", csrf)
			}
			req.Header.Set("Origin", c.baseURL)
		}
		resp, err := c.httpClient.Do(req)
		if err != nil {
			return nil, nil, err
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
		if err != nil {
			return resp, nil, err
		}
		return resp, data, nil
	}

	csrf := ""
	if needsCSRF && c.session != "" {
		var err error
		csrf, err = c.getCSRF(ctx)
		if err != nil {
			return err
		}
	}

	resp, data, err := attempt(csrf)
	if err != nil {
		return err
	}

	// If CSRF failed due to stale token, refresh once and retry.
	if needsCSRF && resp.StatusCode == http.StatusForbidden && c.session != "" && strings.Contains(string(data), "CSRF_FAILED") {
		c.csrfMu.Lock()
		c.csrfToken = ""
		c.csrfMu.Unlock()
		if fresh, ferr := c.getCSRF(ctx); ferr == nil && fresh != "" {
			resp, data, err = attempt(fresh)
			if err != nil {
				return err
			}
		}
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parseAPIError(resp, data)
	}
	if respOut != nil && len(data) > 0 {
		if err := json.Unmarshal(data, respOut); err != nil {
			return fmt.Errorf("decode response from %s %s: %w", method, path, err)
		}
	}
	return nil
}

func parseAPIError(resp *http.Response, data []byte) error {
	apiErr := &APIError{
		Status:    resp.StatusCode,
		RequestID: resp.Header.Get("X-Request-Id"),
	}
	var envelope struct {
		Error struct {
			Code    string          `json:"code"`
			Message string          `json:"message"`
			Details json.RawMessage `json:"details"`
		} `json:"error"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(data, &envelope); err == nil {
		if envelope.Error.Code != "" || envelope.Error.Message != "" {
			apiErr.Code = envelope.Error.Code
			apiErr.Message = envelope.Error.Message
			apiErr.Details = envelope.Error.Details
			return apiErr
		}
		if envelope.Message != "" {
			apiErr.Message = envelope.Message
			return apiErr
		}
	}
	apiErr.Message = strings.TrimSpace(string(data))
	if apiErr.Message == "" {
		apiErr.Message = http.StatusText(resp.StatusCode)
	}
	return apiErr
}

// ---- System & Health ----

func (c *Client) Health(ctx context.Context) (*HealthResponse, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/health", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", UserAgent)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, parseAPIError(resp, data)
	}
	var out HealthResponse
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, err
	}
	out.Edition = resp.Header.Get("X-Nexus-Edition")
	out.Version = resp.Header.Get("X-Nexus-Version")
	return &out, nil
}

func (c *Client) Ready(ctx context.Context) (json.RawMessage, error) {
	var out json.RawMessage
	err := c.doJSON(ctx, http.MethodGet, "/ready", nil, &out, false, false)
	return out, err
}

func (c *Client) SystemStatus(ctx context.Context) (json.RawMessage, error) {
	var out json.RawMessage
	err := c.doJSON(ctx, http.MethodGet, "/v1/system/status", nil, &out, false, true)
	return out, err
}

func (c *Client) SystemUsage(ctx context.Context) (json.RawMessage, error) {
	var out json.RawMessage
	err := c.doJSON(ctx, http.MethodGet, "/v1/system/usage", nil, &out, false, true)
	return out, err
}

func (c *Client) SystemOps(ctx context.Context) (json.RawMessage, error) {
	var out json.RawMessage
	err := c.doJSON(ctx, http.MethodGet, "/v1/system/ops", nil, &out, false, true)
	return out, err
}

// ---- Auth & MCP Token ----

func (c *Client) Login(ctx context.Context, username, password string, rememberMe bool) (*LoginResult, error) {
	body, err := json.Marshal(map[string]any{
		"username":    username,
		"password":    password,
		"remember_me": rememberMe,
	})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/v1/auth/login", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", UserAgent)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, parseAPIError(resp, data)
	}
	var env struct {
		OK      bool        `json:"ok"`
		Session SessionInfo `json:"session"`
	}
	if err := json.Unmarshal(data, &env); err != nil {
		return nil, err
	}
	var sessionToken string
	for _, ck := range resp.Cookies() {
		if ck.Name == SessionCookieName && ck.Value != "" {
			sessionToken = ck.Value
			break
		}
	}
	if sessionToken == "" {
		return nil, errors.New("login succeeded but response did not include nexus_session cookie")
	}
	c.SetSession(sessionToken, env.Session.CSRFToken)
	csrf, _ := c.getCSRF(ctx)
	return &LoginResult{
		Session:      env.Session,
		SessionToken: sessionToken,
		CSRFToken:    csrf,
	}, nil
}

func (c *Client) Session(ctx context.Context) (*SessionInfo, error) {
	var env struct {
		OK      bool        `json:"ok"`
		Session SessionInfo `json:"session"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/v1/auth/session", nil, &env, false, true); err != nil {
		return nil, err
	}
	if env.Session.CSRFToken != "" {
		c.csrfMu.Lock()
		c.csrfToken = env.Session.CSRFToken
		c.csrfMu.Unlock()
	}
	return &env.Session, nil
}

func (c *Client) Logout(ctx context.Context) error {
	return c.doJSON(ctx, http.MethodPost, "/v1/auth/logout", nil, nil, true, true)
}

func (c *Client) GetMCPToken(ctx context.Context) (string, error) {
	var out struct {
		OK    bool   `json:"ok"`
		Token string `json:"token"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/v1/settings/mcp-token", nil, &out, false, true); err != nil {
		return "", err
	}
	return out.Token, nil
}

func (c *Client) ResetMCPToken(ctx context.Context) (string, error) {
	var out struct {
		OK    bool   `json:"ok"`
		Token string `json:"token"`
	}
	if err := c.doJSON(ctx, http.MethodPost, "/v1/settings/mcp-token/reset", nil, &out, true, true); err != nil {
		return "", err
	}
	return out.Token, nil
}

// ---- Nodes Management ----

func (c *Client) ListNodes(ctx context.Context) ([]Node, error) {
	var out struct {
		OK    bool   `json:"ok"`
		Nodes []Node `json:"nodes"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/v1/runtime/nodes", nil, &out, false, true); err != nil {
		return nil, err
	}
	return out.Nodes, nil
}

func (c *Client) GetNode(ctx context.Context, nodeID string) (*Node, error) {
	var out struct {
		OK   bool `json:"ok"`
		Node Node `json:"node"`
	}
	path := "/v1/runtime/nodes/" + url.PathEscape(nodeID)
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &out, false, true); err != nil {
		return nil, err
	}
	return &out.Node, nil
}

func (c *Client) UpdateNode(ctx context.Context, nodeID string, name *string, enabled *bool) (*Node, error) {
	payload := map[string]any{}
	if name != nil {
		payload["name"] = *name
	}
	if enabled != nil {
		payload["enabled"] = *enabled
	}
	var out struct {
		OK   bool `json:"ok"`
		Node Node `json:"node"`
	}
	path := "/v1/runtime/nodes/" + url.PathEscape(nodeID)
	if err := c.doJSON(ctx, http.MethodPatch, path, payload, &out, true, true); err != nil {
		return nil, err
	}
	return &out.Node, nil
}

func (c *Client) DeleteNode(ctx context.Context, nodeID string) error {
	path := "/v1/runtime/nodes/" + url.PathEscape(nodeID)
	return c.doJSON(ctx, http.MethodDelete, path, nil, nil, true, true)
}

func (c *Client) CreatePairingCode(ctx context.Context) (*PairingCode, error) {
	var out struct {
		OK      bool        `json:"ok"`
		Pairing PairingCode `json:"pairing"`
	}
	if err := c.doJSON(ctx, http.MethodPost, "/v1/runtime/nodes/pairing-codes", nil, &out, false, true); err != nil {
		return nil, err
	}
	return &out.Pairing, nil
}

func (c *Client) NodeOverview(ctx context.Context, nodeID string) (json.RawMessage, error) {
	var out json.RawMessage
	path := "/v1/runtime/nodes/" + url.PathEscape(nodeID) + "/overview"
	err := c.doJSON(ctx, http.MethodGet, path, nil, &out, false, true)
	return out, err
}

func (c *Client) NodeDiagnostics(ctx context.Context, nodeID string) (json.RawMessage, error) {
	var out json.RawMessage
	path := "/v1/runtime/nodes/" + url.PathEscape(nodeID) + "/diagnostics"
	err := c.doJSON(ctx, http.MethodGet, path, nil, &out, false, true)
	return out, err
}

// NodeRuntime proxies arbitrary GET/POST/DELETE requests to /v1/runtime/nodes/{id}/{subpath}.
func (c *Client) NodeRuntime(ctx context.Context, nodeID, method, subpath string, body any) (json.RawMessage, error) {
	subpath = strings.TrimLeft(strings.TrimSpace(subpath), "/")
	if subpath == "" {
		return nil, errors.New("runtime subpath is required")
	}
	method = strings.ToUpper(strings.TrimSpace(method))
	if method == "" {
		method = http.MethodGet
	}
	var out json.RawMessage
	path := "/v1/runtime/nodes/" + url.PathEscape(nodeID) + "/" + subpath
	err := c.doJSON(ctx, method, path, body, &out, false, true)
	return out, err
}

// ---- Tool Policy ----

func (c *Client) GetToolPolicy(ctx context.Context) (*ToolPolicyView, error) {
	var out ToolPolicyView
	if err := c.doJSON(ctx, http.MethodGet, "/v1/settings/tools", nil, &out, false, true); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) ToggleToolPolicy(ctx context.Context, toolName string, enabled bool) (*ToolPolicyView, error) {
	var out ToolPolicyView
	err := c.doJSON(ctx, http.MethodPost, "/v1/settings/tools", map[string]any{
		"action":  "toggle",
		"name":    toolName,
		"enabled": enabled,
	}, &out, true, true)
	return &out, err
}

func (c *Client) SaveToolProfile(ctx context.Context, profileName string, replace bool) (*ToolPolicyView, error) {
	var out ToolPolicyView
	err := c.doJSON(ctx, http.MethodPost, "/v1/settings/tools", map[string]any{
		"action":  "save",
		"name":    profileName,
		"replace": replace,
	}, &out, true, true)
	return &out, err
}

func (c *Client) ActivateToolProfile(ctx context.Context, profileName string) (*ToolPolicyView, error) {
	var out ToolPolicyView
	err := c.doJSON(ctx, http.MethodPost, "/v1/settings/tools", map[string]any{
		"action": "activate",
		"name":   profileName,
	}, &out, true, true)
	return &out, err
}

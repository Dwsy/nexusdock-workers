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
)

// MCPOptions controls which MCP endpoint variant is targeted.
type MCPOptions struct {
	Manual       bool
	PinnedNodeID string
}

func (c *Client) mcpPath(opts MCPOptions) string {
	if opts.Manual {
		if strings.TrimSpace(opts.PinnedNodeID) != "" {
			return "/mcp/manual/nodes/" + url.PathEscape(strings.TrimSpace(opts.PinnedNodeID))
		}
		return "/mcp/manual"
	}
	return "/mcp"
}

func (c *Client) nextRPCID() uint64 {
	c.rpcMu.Lock()
	defer c.rpcMu.Unlock()
	c.rpcSeq++
	return c.rpcSeq
}

// MCPRaw sends a raw JSON-RPC 2.0 request to /mcp (or /mcp/manual) and returns the parsed response.
func (c *Client) MCPRaw(ctx context.Context, method string, params any, opts MCPOptions) (*JSONRPCResponse, error) {
	rpcReq := JSONRPCRequest{
		JSONRPC: "2.0",
		ID:      c.nextRPCID(),
		Method:  method,
		Params:  params,
	}
	body, err := json.Marshal(rpcReq)
	if err != nil {
		return nil, fmt.Errorf("marshal mcp request: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+c.mcpPath(opts), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", UserAgent)
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	} else if c.session != "" {
		req.Header.Set("Cookie", SessionCookieName+"="+c.session)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// MCP 401/400 may return a JSON-RPC error envelope.
		var rpcErrEnv JSONRPCResponse
		if json.Unmarshal(data, &rpcErrEnv) == nil && rpcErrEnv.Error != nil {
			return nil, &APIError{
				Status:    resp.StatusCode,
				Code:      fmt.Sprintf("RPC_%d", rpcErrEnv.Error.Code),
				Message:   rpcErrEnv.Error.Message,
				RequestID: resp.Header.Get("X-Request-Id"),
			}
		}
		return nil, parseAPIError(resp, data)
	}
	var rpcResp JSONRPCResponse
	if err := json.Unmarshal(data, &rpcResp); err != nil {
		return nil, fmt.Errorf("decode mcp response: %w", err)
	}
	if rpcResp.Error != nil {
		return &rpcResp, rpcResp.Error
	}
	return &rpcResp, nil
}

// MCPInitialize calls the MCP initialize method.
func (c *Client) MCPInitialize(ctx context.Context, opts MCPOptions) (json.RawMessage, error) {
	resp, err := c.MCPRaw(ctx, "initialize", map[string]any{
		"protocolVersion": "2025-03-26",
		"capabilities":    map[string]any{},
		"clientInfo": map[string]any{
			"name":    "nexusdock-cli",
			"version": "0.1.0",
		},
	}, opts)
	if err != nil {
		return nil, err
	}
	return resp.Result, nil
}

// MCPPing calls the MCP ping method.
func (c *Client) MCPPing(ctx context.Context, opts MCPOptions) error {
	_, err := c.MCPRaw(ctx, "ping", map[string]any{}, opts)
	return err
}

// ListTools calls MCP tools/list.
func (c *Client) ListTools(ctx context.Context, opts MCPOptions) ([]MCPToolDefinition, error) {
	resp, err := c.MCPRaw(ctx, "tools/list", map[string]any{}, opts)
	if err != nil {
		return nil, err
	}
	var out struct {
		Tools []MCPToolDefinition `json:"tools"`
	}
	if err := json.Unmarshal(resp.Result, &out); err != nil {
		return nil, fmt.Errorf("decode tools/list: %w", err)
	}
	return out.Tools, nil
}

// CallTool invokes an MCP tool via tools/call.
func (c *Client) CallTool(ctx context.Context, name string, args map[string]any, opts MCPOptions) (*MCPToolCallResult, error) {
	if args == nil {
		args = map[string]any{}
	}
	resp, err := c.MCPRaw(ctx, "tools/call", map[string]any{
		"name":      name,
		"arguments": args,
	}, opts)
	if err != nil {
		return nil, err
	}
	var out MCPToolCallResult
	if err := json.Unmarshal(resp.Result, &out); err != nil {
		return nil, fmt.Errorf("decode tools/call result: %w", err)
	}
	return &out, nil
}

// AgentDockContext calls the canonical agentdock_context MCP tool.
func (c *Client) AgentDockContext(ctx context.Context) (*AgentDockContext, json.RawMessage, error) {
	res, err := c.CallTool(ctx, "agentdock_context", map[string]any{}, MCPOptions{})
	if err != nil {
		return nil, nil, err
	}
	if res.IsError {
		return nil, nil, errors.New(res.ErrorText())
	}
	raw := res.UnwrapJSON()
	var parsed AgentDockContext
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, raw, fmt.Errorf("parse agentdock_context payload: %w", err)
	}
	return &parsed, raw, nil
}

// ResolveNodeID resolves a target node ID using:
// 1. explicit nodeID (matches exact node_id or case-insensitive node name if needed)
// 2. defaultNode from config
// 3. auto-select if exactly 1 online node is connected (or 1 node provides the optional capability)
func (c *Client) ResolveNodeID(ctx context.Context, explicit, defaultNode, requiredCap string) (string, error) {
	candidate := strings.TrimSpace(explicit)
	if candidate == "" {
		candidate = strings.TrimSpace(defaultNode)
	}
	if candidate != "" && strings.HasPrefix(candidate, "node_") {
		return candidate, nil
	}

	adCtx, _, err := c.AgentDockContext(ctx)
	if err != nil {
		if candidate != "" {
			return candidate, nil
		}
		return "", fmt.Errorf("auto-resolve node_id via agentdock_context: %w", err)
	}

	// If caller passed a human-friendly node name instead of node_id, resolve it.
	if candidate != "" {
		for _, n := range adCtx.Nodes {
			if n.NodeID == candidate || strings.EqualFold(n.Name, candidate) {
				return n.NodeID, nil
			}
		}
		// Fallback: return as-is so server returns canonical error.
		return candidate, nil
	}

	var online []AgentDockContextNode
	for _, n := range adCtx.Nodes {
		if !n.Online {
			continue
		}
		if requiredCap != "" && !hasCapability(n.Capabilities, requiredCap) {
			continue
		}
		online = append(online, n)
	}
	if len(online) == 1 {
		return online[0].NodeID, nil
	}
	if len(online) == 0 {
		if requiredCap != "" {
			return "", fmt.Errorf("no online node provides capability %q", requiredCap)
		}
		return "", errors.New("no online AgentDock nodes found; pass --node <node_id>")
	}
	ids := make([]string, 0, len(online))
	for _, n := range online {
		ids = append(ids, fmt.Sprintf("%s (%s)", n.NodeID, n.Name))
	}
	return "", fmt.Errorf("multiple online nodes available (%s); specify --node <node_id>", strings.Join(ids, ", "))
}

func hasCapability(caps []string, target string) bool {
	for _, c := range caps {
		if c == target {
			return true
		}
	}
	return false
}

// ToolProviderNodes extracts the `node_id` enum from an MCP tool's inputSchema, if present.
func ToolProviderNodes(tool MCPToolDefinition) []string {
	if len(tool.InputSchema) == 0 {
		return nil
	}
	var schema struct {
		Properties map[string]struct {
			Enum []string `json:"enum"`
		} `json:"properties"`
	}
	if err := json.Unmarshal(tool.InputSchema, &schema); err != nil {
		return nil
	}
	if prop, ok := schema.Properties["node_id"]; ok {
		return prop.Enum
	}
	return nil
}

// ToolRequiresNodeID reports whether inputSchema.properties contains node_id.
func ToolRequiresNodeID(tool MCPToolDefinition) bool {
	if len(tool.InputSchema) == 0 {
		return false
	}
	var schema struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	if err := json.Unmarshal(tool.InputSchema, &schema); err != nil {
		return false
	}
	_, ok := schema.Properties["node_id"]
	return ok
}

// ErrorText extracts a human-readable error message from a failed MCPToolCallResult.
func (r *MCPToolCallResult) ErrorText() string {
	if r == nil {
		return "empty tool result"
	}
	var parts []string
	for _, b := range r.Content {
		if b.Type == "text" && strings.TrimSpace(b.Text) != "" {
			parts = append(parts, strings.TrimSpace(b.Text))
		}
	}
	if len(parts) > 0 {
		return strings.Join(parts, "\n")
	}
	if len(r.StructuredContent) > 0 {
		return string(r.StructuredContent)
	}
	return "tool call returned error"
}

// UnwrapJSON extracts the most useful JSON payload from an MCPToolCallResult:
// 1. structuredContent if present and non-null
// 2. first text block parsed as JSON if valid JSON
// 3. otherwise marshals the full MCPToolCallResult.
func (r *MCPToolCallResult) UnwrapJSON() json.RawMessage {
	if r == nil {
		return json.RawMessage("null")
	}
	if len(r.StructuredContent) > 0 && string(bytes.TrimSpace(r.StructuredContent)) != "null" {
		return r.StructuredContent
	}
	if len(r.Content) == 1 && r.Content[0].Type == "text" {
		trimmed := bytes.TrimSpace([]byte(r.Content[0].Text))
		if len(trimmed) > 0 && json.Valid(trimmed) {
			return json.RawMessage(trimmed)
		}
	}
	raw, _ := json.Marshal(r)
	return raw
}

// UnwrapText returns plain text if the result is a single text block, or formatted JSON otherwise.
func (r *MCPToolCallResult) UnwrapText() string {
	if r == nil {
		return ""
	}
	if len(r.Content) == 1 && r.Content[0].Type == "text" {
		return r.Content[0].Text
	}
	if len(r.StructuredContent) > 0 && string(bytes.TrimSpace(r.StructuredContent)) != "null" {
		var buf bytes.Buffer
		if err := json.Indent(&buf, r.StructuredContent, "", "  "); err == nil {
			return buf.String()
		}
		return string(r.StructuredContent)
	}
	var parts []string
	for _, b := range r.Content {
		if b.Type == "text" && b.Text != "" {
			parts = append(parts, b.Text)
		}
	}
	if len(parts) > 0 {
		return strings.Join(parts, "\n")
	}
	raw, _ := json.MarshalIndent(r, "", "  ")
	return string(raw)
}

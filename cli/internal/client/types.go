package client

import (
	"encoding/json"
	"fmt"
)

// APIError represents an HTTP or structured error returned by NexusDock Workers.
type APIError struct {
	Status    int             `json:"status"`
	Code      string          `json:"code"`
	Message   string          `json:"message"`
	RequestID string          `json:"request_id,omitempty"`
	Details   json.RawMessage `json:"details,omitempty"`
}

func (e *APIError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("HTTP %d (%s): %s", e.Status, e.Code, e.Message)
	}
	return fmt.Sprintf("HTTP %d: %s", e.Status, e.Message)
}

// HealthResponse is returned by GET /health.
type HealthResponse struct {
	OK      bool   `json:"ok"`
	Service string `json:"service"`
	Edition string `json:"edition,omitempty"`
	Version string `json:"version,omitempty"`
}

// SessionInfo matches GET /v1/auth/session and POST /v1/auth/login.
type SessionInfo struct {
	ID                 string `json:"id"`
	UserID             string `json:"userId,omitempty"`
	Username           string `json:"username,omitempty"`
	DisplayName        string `json:"displayName,omitempty"`
	MustChangePassword bool   `json:"mustChangePassword,omitempty"`
	CSRFToken          string `json:"csrf_token,omitempty"`
	ExpiresAt          string `json:"expiresAt,omitempty"`
}

// LoginResult is returned by Login().
type LoginResult struct {
	Session      SessionInfo `json:"session"`
	SessionToken string      `json:"-"`
	CSRFToken    string      `json:"csrf_token,omitempty"`
}

// Node represents a node returned by /v1/runtime/nodes.
type Node struct {
	ID              string          `json:"id"`
	PublicID        string          `json:"public_id,omitempty"`
	DeviceID        string          `json:"device_id,omitempty"`
	Name            string          `json:"name"`
	OS              string          `json:"os,omitempty"`
	Arch            string          `json:"arch,omitempty"`
	Version         string          `json:"version,omitempty"`
	Online          bool            `json:"online"`
	Enabled         bool            `json:"enabled"`
	Capabilities    []string        `json:"capabilities,omitempty"`
	LastHeartbeatAt string          `json:"last_heartbeat_at,omitempty"`
	CreatedAt       string          `json:"created_at,omitempty"`
	Extra           json.RawMessage `json:"-"`
}

// EffectiveID returns the public node ID (id or public_id).
func (n Node) EffectiveID() string {
	if n.ID != "" {
		return n.ID
	}
	return n.PublicID
}

// UnmarshalJSON handles both bool and numeric (0/1) online/enabled fields from SQLite/DO.
func (n *Node) UnmarshalJSON(data []byte) error {
	type rawNode struct {
		ID              string   `json:"id"`
		PublicID        string   `json:"public_id"`
		DeviceID        string   `json:"device_id"`
		Name            string   `json:"name"`
		OS              string   `json:"os"`
		Arch            string   `json:"arch"`
		Version         string   `json:"version"`
		Online          any      `json:"online"`
		Enabled         any      `json:"enabled"`
		Capabilities    []string `json:"capabilities"`
		LastHeartbeatAt string   `json:"last_heartbeat_at"`
		CreatedAt       string   `json:"created_at"`
	}
	var r rawNode
	if err := json.Unmarshal(data, &r); err != nil {
		return err
	}
	n.ID = r.ID
	n.PublicID = r.PublicID
	n.DeviceID = r.DeviceID
	n.Name = r.Name
	n.OS = r.OS
	n.Arch = r.Arch
	n.Version = r.Version
	n.Online = toBool(r.Online)
	n.Enabled = toBool(r.Enabled)
	n.Capabilities = r.Capabilities
	n.LastHeartbeatAt = r.LastHeartbeatAt
	n.CreatedAt = r.CreatedAt
	n.Extra = append(json.RawMessage(nil), data...)
	return nil
}

func toBool(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case float64:
		return x != 0
	case int:
		return x != 0
	default:
		return false
	}
}

// PairingCode is returned by POST /v1/runtime/nodes/pairing-codes.
type PairingCode struct {
	Code      string `json:"code"`
	ExpiresAt string `json:"expires_at"`
}

// ToolPolicyTool describes one tool in /v1/settings/tools.
type ToolPolicyTool struct {
	Name      string   `json:"name"`
	Title     string   `json:"title,omitempty"`
	Source    string   `json:"source"`
	Nodes     []string `json:"nodes"`
	Available bool     `json:"available"`
	Enabled   bool     `json:"enabled"`
}

// ToolPolicyView is returned by GET/POST /v1/settings/tools.
type ToolPolicyView struct {
	ActiveProfile string           `json:"active_profile"`
	Profiles      []string         `json:"profiles"`
	Tools         []ToolPolicyTool `json:"tools"`
}

// MCP JSON-RPC 2.0 structures.
type JSONRPCRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      any    `json:"id,omitempty"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type JSONRPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *JSONRPCError) Error() string {
	return fmt.Sprintf("MCP RPC error %d: %s", e.Code, e.Message)
}

type JSONRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *JSONRPCError   `json:"error,omitempty"`
}

// MCPToolDefinition is returned inside tools/list.
type MCPToolDefinition struct {
	Name         string          `json:"name"`
	Title        string          `json:"title,omitempty"`
	Description  string          `json:"description,omitempty"`
	InputSchema  json.RawMessage `json:"inputSchema,omitempty"`
	OutputSchema json.RawMessage `json:"outputSchema,omitempty"`
	Annotations  json.RawMessage `json:"annotations,omitempty"`
	Meta         json.RawMessage `json:"_meta,omitempty"`
	NodeTool     bool            `json:"nodeTool,omitempty"`
}

// MCPContentBlock represents one content item in an MCP tools/call response.
type MCPContentBlock struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	Data     string `json:"data,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
}

// MCPToolCallResult is the standard MCP tools/call result envelope.
type MCPToolCallResult struct {
	Content           []MCPContentBlock `json:"content,omitempty"`
	StructuredContent json.RawMessage   `json:"structuredContent,omitempty"`
	IsError           bool              `json:"isError,omitempty"`
}

// AgentDockContext is the parsed output of agentdock_context.
type AgentDockContext struct {
	Nodes  []AgentDockContextNode `json:"nodes"`
	Shared json.RawMessage        `json:"shared,omitempty"`
}

// AgentDockContextNode is one node entry in agentdock_context.
type AgentDockContextNode struct {
	NodeID       string          `json:"node_id"`
	Name         string          `json:"name"`
	Online       bool            `json:"online"`
	OS           string          `json:"os,omitempty"`
	Arch         string          `json:"arch,omitempty"`
	Version      string          `json:"version,omitempty"`
	Capabilities []string        `json:"capabilities,omitempty"`
	Context      json.RawMessage `json:"context,omitempty"`
}

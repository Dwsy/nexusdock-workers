package jsonl

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/uvwt/nexusdock-workers/cli/internal/client"
)

const (
	scannerInitBuf = 64 * 1024
	scannerMaxBuf  = 16 << 20 // 16 MiB
)

// Request represents a single JSONL command line.
type Request struct {
	ID      any            `json:"id,omitempty"`
	Op      string         `json:"op"`
	NodeID  string         `json:"node_id,omitempty"`
	Tool    string         `json:"tool,omitempty"`
	Args    map[string]any `json:"args,omitempty"`
	Code    string         `json:"code,omitempty"`
	Expr    string         `json:"expr,omitempty"`
	Method  string         `json:"method,omitempty"`
	Path    string         `json:"path,omitempty"`
	Params  any            `json:"params,omitempty"`
	Body    any            `json:"body,omitempty"`
	Name    string         `json:"name,omitempty"`
	Enabled *bool          `json:"enabled,omitempty"`
	Replace bool           `json:"replace,omitempty"`
	Manual  bool           `json:"manual,omitempty"`
	Search  string         `json:"search,omitempty"`
	Raw     bool           `json:"raw,omitempty"`
}

// UnmarshalJSON decodes Request and accepts "cmd" as an alias when "op" is empty.
func (r *Request) UnmarshalJSON(data []byte) error {
	type alias Request
	var aux struct {
		alias
		Cmd string `json:"cmd"`
	}
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	*r = Request(aux.alias)
	if strings.TrimSpace(r.Op) == "" && strings.TrimSpace(aux.Cmd) != "" {
		r.Op = aux.Cmd
	}
	return nil
}

// ErrorDetail describes a structured error in a JSONL Response.
type ErrorDetail struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Response represents a single-line JSONL output record.
type Response struct {
	ID        any          `json:"id,omitempty"`
	OK        bool         `json:"ok"`
	Op        string       `json:"op,omitempty"`
	NodeID    string       `json:"node_id,omitempty"`
	ElapsedMS int64        `json:"elapsed_ms"`
	Result    any          `json:"result,omitempty"`
	Error     *ErrorDetail `json:"error,omitempty"`
}

// Options configures Runner execution behavior.
type Options struct {
	DefaultNode string
	Concurrency int
	FailFast    bool
}

// Runner executes JSONL request streams against a NexusDock client.
type Runner struct {
	client *client.Client
	opts   Options
}

// New constructs a Runner.
func New(c *client.Client, opts Options) *Runner {
	return &Runner{
		client: c,
		opts:   opts,
	}
}

type errFlusher interface {
	Flush() error
}

type plainFlusher interface {
	Flush()
}

type reqError struct {
	code    string
	message string
}

func (e *reqError) Error() string {
	return e.message
}

// Run reads JSONL requests from r and writes single-line JSONL responses to w.
func (rn *Runner) Run(ctx context.Context, r io.Reader, w io.Writer) error {
	if rn.client == nil {
		return errors.New("jsonl runner: client is nil")
	}

	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, scannerInitBuf), scannerMaxBuf)

	var writeMu sync.Mutex
	writeResp := func(resp Response) error {
		data, err := json.Marshal(resp)
		if err != nil {
			fallback, _ := json.Marshal(Response{
				ID:        resp.ID,
				OK:        false,
				Op:        resp.Op,
				NodeID:    resp.NodeID,
				ElapsedMS: resp.ElapsedMS,
				Error: &ErrorDetail{
					Code:    "ENCODE_ERROR",
					Message: err.Error(),
				},
			})
			data = fallback
		}
		data = append(data, '\n')

		writeMu.Lock()
		defer writeMu.Unlock()
		if _, err := w.Write(data); err != nil {
			return err
		}
		if f, ok := w.(errFlusher); ok {
			return f.Flush()
		}
		if f, ok := w.(plainFlusher); ok {
			f.Flush()
		}
		return nil
	}

	if rn.opts.Concurrency <= 1 {
		return rn.runSequential(ctx, scanner, writeResp)
	}
	return rn.runConcurrent(ctx, scanner, writeResp)
}

func (rn *Runner) runSequential(ctx context.Context, scanner *bufio.Scanner, writeResp func(Response) error) error {
	for scanner.Scan() {
		if err := ctx.Err(); err != nil {
			return err
		}
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}

		var req Request
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			resp := Response{
				OK: false,
				Error: &ErrorDetail{
					Code:    "INVALID_JSON",
					Message: err.Error(),
				},
			}
			if werr := writeResp(resp); werr != nil {
				return werr
			}
			if rn.opts.FailFast {
				return fmt.Errorf("fail-fast: INVALID_JSON: %w", err)
			}
			continue
		}

		resp := rn.Execute(ctx, req)
		if werr := writeResp(resp); werr != nil {
			return werr
		}
		if rn.opts.FailFast && !resp.OK {
			return failFastError(resp)
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	return ctx.Err()
}

func (rn *Runner) runConcurrent(ctx context.Context, scanner *bufio.Scanner, writeResp func(Response) error) error {
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var (
		errMu    sync.Mutex
		firstErr error
	)
	recordErr := func(err error) {
		if err == nil {
			return
		}
		errMu.Lock()
		if firstErr == nil {
			firstErr = err
		}
		errMu.Unlock()
		cancel()
	}

	jobs := make(chan Request, rn.opts.Concurrency)
	var wg sync.WaitGroup
	for i := 0; i < rn.opts.Concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for req := range jobs {
				if runCtx.Err() != nil {
					return
				}
				resp := rn.Execute(runCtx, req)
				if werr := writeResp(resp); werr != nil {
					recordErr(werr)
					return
				}
				if rn.opts.FailFast && !resp.OK {
					recordErr(failFastError(resp))
					return
				}
			}
		}()
	}

scanLoop:
	for scanner.Scan() {
		if runCtx.Err() != nil {
			break
		}
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}

		var req Request
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			resp := Response{
				OK: false,
				Error: &ErrorDetail{
					Code:    "INVALID_JSON",
					Message: err.Error(),
				},
			}
			if werr := writeResp(resp); werr != nil {
				recordErr(werr)
				break
			}
			if rn.opts.FailFast {
				recordErr(fmt.Errorf("fail-fast: INVALID_JSON: %w", err))
				break
			}
			continue
		}

		select {
		case jobs <- req:
		case <-runCtx.Done():
			break scanLoop
		}
	}

	close(jobs)
	wg.Wait()

	errMu.Lock()
	err := firstErr
	errMu.Unlock()
	if err != nil {
		return err
	}
	if serr := scanner.Err(); serr != nil {
		return serr
	}
	return ctx.Err()
}

func failFastError(resp Response) error {
	if resp.Error != nil {
		return fmt.Errorf("fail-fast: %s: %s", resp.Error.Code, resp.Error.Message)
	}
	return errors.New("fail-fast: request failed")
}

// Execute runs a single Request and returns its Response.
func (rn *Runner) Execute(ctx context.Context, req Request) Response {
	start := time.Now()
	op := strings.ToLower(strings.TrimSpace(req.Op))
	resp := Response{
		ID:     req.ID,
		Op:     op,
		NodeID: strings.TrimSpace(req.NodeID),
	}

	result, nodeID, err := rn.dispatch(ctx, op, req)
	if nodeID != "" {
		resp.NodeID = nodeID
	}
	resp.ElapsedMS = time.Since(start).Milliseconds()

	if err != nil {
		resp.OK = false
		resp.Error = classifyError(err)
		return resp
	}
	resp.OK = true
	resp.Result = result
	return resp
}

func (rn *Runner) dispatch(ctx context.Context, op string, req Request) (any, string, error) {
	if op == "" {
		return nil, "", &reqError{code: "INVALID_ARGS", message: "op is required"}
	}

	switch op {
	// System & Health
	case "ping":
		opts := client.MCPOptions{Manual: req.Manual, PinnedNodeID: strings.TrimSpace(req.NodeID)}
		if err := rn.client.MCPPing(ctx, opts); err != nil {
			return nil, "", err
		}
		return map[string]any{"pong": true}, "", nil

	case "health":
		res, err := rn.client.Health(ctx)
		return res, "", err

	case "ready":
		res, err := rn.client.Ready(ctx)
		return res, "", err

	case "status":
		res, err := rn.client.SystemStatus(ctx)
		return res, "", err

	case "ops":
		res, err := rn.client.SystemOps(ctx)
		return res, "", err

	case "usage":
		res, err := rn.client.SystemUsage(ctx)
		return res, "", err

	// Context
	case "context":
		parsed, raw, err := rn.client.AgentDockContext(ctx)
		if err != nil {
			return nil, "", err
		}
		if req.Raw && len(raw) > 0 {
			return raw, "", nil
		}
		return parsed, "", nil

	// Nodes Management
	case "nodes.list":
		nodes, err := rn.client.ListNodes(ctx)
		if err != nil {
			return nil, "", err
		}
		if nodes == nil {
			nodes = []client.Node{}
		}
		return nodes, "", nil

	case "nodes.get":
		nodeID, err := rn.resolveNode(ctx, req.NodeID, true)
		if err != nil {
			return nil, "", err
		}
		res, err := rn.client.GetNode(ctx, nodeID)
		return res, nodeID, err

	case "nodes.pair_code":
		res, err := rn.client.CreatePairingCode(ctx)
		return res, "", err

	case "nodes.enable":
		nodeID, err := rn.resolveNode(ctx, req.NodeID, false)
		if err != nil {
			return nil, "", err
		}
		enabled := true
		res, err := rn.client.UpdateNode(ctx, nodeID, nil, &enabled)
		return res, nodeID, err

	case "nodes.disable":
		nodeID, err := rn.resolveNode(ctx, req.NodeID, false)
		if err != nil {
			return nil, "", err
		}
		enabled := false
		res, err := rn.client.UpdateNode(ctx, nodeID, nil, &enabled)
		return res, nodeID, err

	case "nodes.rename":
		nodeID, err := rn.resolveNode(ctx, req.NodeID, false)
		if err != nil {
			return nil, "", err
		}
		name := strings.TrimSpace(req.Name)
		if name == "" {
			return nil, nodeID, &reqError{code: "INVALID_ARGS", message: "name is required for nodes.rename"}
		}
		res, err := rn.client.UpdateNode(ctx, nodeID, &name, nil)
		return res, nodeID, err

	case "nodes.delete":
		nodeID, err := rn.resolveNode(ctx, req.NodeID, false)
		if err != nil {
			return nil, "", err
		}
		if err := rn.client.DeleteNode(ctx, nodeID); err != nil {
			return nil, nodeID, err
		}
		return map[string]any{"deleted": true, "node_id": nodeID}, nodeID, nil

	case "nodes.overview":
		nodeID, err := rn.resolveNode(ctx, req.NodeID, true)
		if err != nil {
			return nil, "", err
		}
		res, err := rn.client.NodeOverview(ctx, nodeID)
		return res, nodeID, err

	case "nodes.diagnostics":
		nodeID, err := rn.resolveNode(ctx, req.NodeID, true)
		if err != nil {
			return nil, "", err
		}
		res, err := rn.client.NodeDiagnostics(ctx, nodeID)
		return res, nodeID, err

	case "nodes.runtime":
		nodeID, err := rn.resolveNode(ctx, req.NodeID, true)
		if err != nil {
			return nil, "", err
		}
		if strings.TrimSpace(req.Path) == "" {
			return nil, nodeID, &reqError{code: "INVALID_ARGS", message: "path is required for nodes.runtime"}
		}
		res, err := rn.client.NodeRuntime(ctx, nodeID, req.Method, req.Path, req.Body)
		return res, nodeID, err

	// Tool Policy
	case "policy.list":
		res, err := rn.client.GetToolPolicy(ctx)
		return res, "", err

	case "policy.toggle":
		name := firstNonEmpty(req.Name, req.Tool)
		if name == "" {
			return nil, "", &reqError{code: "INVALID_ARGS", message: "name is required for policy.toggle"}
		}
		if req.Enabled == nil {
			return nil, "", &reqError{code: "INVALID_ARGS", message: "enabled is required for policy.toggle"}
		}
		res, err := rn.client.ToggleToolPolicy(ctx, name, *req.Enabled)
		return res, "", err

	case "policy.save":
		name := strings.TrimSpace(req.Name)
		if name == "" {
			return nil, "", &reqError{code: "INVALID_ARGS", message: "name is required for policy.save"}
		}
		res, err := rn.client.SaveToolProfile(ctx, name, req.Replace)
		return res, "", err

	case "policy.activate":
		name := strings.TrimSpace(req.Name)
		if name == "" {
			return nil, "", &reqError{code: "INVALID_ARGS", message: "name is required for policy.activate"}
		}
		res, err := rn.client.ActivateToolProfile(ctx, name)
		return res, "", err

	// MCP Tools
	case "tools.list":
		return rn.handleToolsList(ctx, req, false)

	case "tools.search":
		return rn.handleToolsList(ctx, req, true)

	case "tools.inspect":
		toolName := firstNonEmpty(req.Tool, req.Name)
		if toolName == "" {
			return nil, "", &reqError{code: "INVALID_ARGS", message: "tool name is required for tools.inspect"}
		}
		opts := client.MCPOptions{Manual: req.Manual, PinnedNodeID: strings.TrimSpace(req.NodeID)}
		tools, err := rn.client.ListTools(ctx, opts)
		if err != nil {
			return nil, "", err
		}
		for _, t := range tools {
			if t.Name == toolName {
				return t, strings.TrimSpace(req.NodeID), nil
			}
		}
		return nil, strings.TrimSpace(req.NodeID), &reqError{
			code:    "NOT_FOUND",
			message: fmt.Sprintf("tool %q not found", toolName),
		}

	case "tools.call":
		return rn.handleToolsCall(ctx, req)

	// CodeMode / run_code
	case "run_code", "codemode":
		return rn.handleRunCode(ctx, req)

	// Raw MCP JSON-RPC
	case "mcp.raw":
		method := strings.TrimSpace(req.Method)
		if method == "" {
			return nil, "", &reqError{code: "INVALID_ARGS", message: "method is required for mcp.raw"}
		}
		opts := client.MCPOptions{Manual: req.Manual, PinnedNodeID: strings.TrimSpace(req.NodeID)}
		rpcResp, err := rn.client.MCPRaw(ctx, method, req.Params, opts)
		if err != nil {
			return nil, strings.TrimSpace(req.NodeID), err
		}
		if req.Raw {
			return rpcResp, strings.TrimSpace(req.NodeID), nil
		}
		return rpcResp.Result, strings.TrimSpace(req.NodeID), nil

	default:
		return nil, "", &reqError{code: "UNKNOWN_OP", message: fmt.Sprintf("unknown op %q", req.Op)}
	}
}

func (rn *Runner) resolveNode(ctx context.Context, explicit string, allowAuto bool) (string, error) {
	candidate := strings.TrimSpace(explicit)
	if candidate == "" {
		candidate = strings.TrimSpace(rn.opts.DefaultNode)
	}
	if candidate != "" {
		if strings.HasPrefix(candidate, "node_") {
			return candidate, nil
		}
		return rn.client.ResolveNodeID(ctx, candidate, "", "")
	}
	if !allowAuto {
		return "", &reqError{code: "INVALID_ARGS", message: "node_id is required"}
	}
	return rn.client.ResolveNodeID(ctx, "", "", "")
}

func (rn *Runner) handleToolsList(ctx context.Context, req Request, requireSearch bool) (any, string, error) {
	search := strings.TrimSpace(req.Search)
	if requireSearch && search == "" {
		return nil, "", &reqError{code: "INVALID_ARGS", message: "search is required for tools.search"}
	}

	nodeFilter := strings.TrimSpace(req.NodeID)
	opts := client.MCPOptions{Manual: req.Manual, PinnedNodeID: nodeFilter}
	tools, err := rn.client.ListTools(ctx, opts)
	if err != nil {
		return nil, nodeFilter, err
	}

	needle := strings.ToLower(search)
	filtered := make([]client.MCPToolDefinition, 0, len(tools))
	for _, t := range tools {
		if nodeFilter != "" {
			providers := client.ToolProviderNodes(t)
			if len(providers) > 0 && !containsString(providers, nodeFilter) {
				continue
			}
			if len(providers) == 0 && !req.Manual {
				continue
			}
		}
		if needle != "" {
			if !strings.Contains(strings.ToLower(t.Name), needle) &&
				!strings.Contains(strings.ToLower(t.Title), needle) &&
				!strings.Contains(strings.ToLower(t.Description), needle) {
				continue
			}
		}
		filtered = append(filtered, t)
	}
	return filtered, nodeFilter, nil
}

func (rn *Runner) handleToolsCall(ctx context.Context, req Request) (any, string, error) {
	toolName := firstNonEmpty(req.Tool, req.Name)
	if toolName == "" {
		return nil, "", &reqError{code: "INVALID_ARGS", message: "tool is required for tools.call"}
	}

	args := make(map[string]any, len(req.Args)+1)
	for k, v := range req.Args {
		args[k] = v
	}

	opts := client.MCPOptions{Manual: req.Manual, PinnedNodeID: strings.TrimSpace(req.NodeID)}
	resolvedNodeID := ""

	if existing, ok := args["node_id"].(string); ok && strings.TrimSpace(existing) != "" {
		resolvedNodeID = strings.TrimSpace(existing)
	} else if strings.TrimSpace(req.NodeID) != "" {
		nid, err := rn.client.ResolveNodeID(ctx, req.NodeID, "", "")
		if err != nil {
			return nil, "", err
		}
		resolvedNodeID = nid
		args["node_id"] = nid
	} else {
		// Inspect tool schema to see if node_id is required.
		tools, err := rn.client.ListTools(ctx, opts)
		if err == nil {
			for _, t := range tools {
				if t.Name == toolName {
					if client.ToolRequiresNodeID(t) {
						nid, rerr := rn.client.ResolveNodeID(ctx, "", rn.opts.DefaultNode, "")
						if rerr != nil {
							return nil, "", rerr
						}
						resolvedNodeID = nid
						args["node_id"] = nid
					}
					break
				}
			}
		} else if strings.TrimSpace(rn.opts.DefaultNode) != "" && toolName != "agentdock_context" {
			nid, rerr := rn.client.ResolveNodeID(ctx, "", rn.opts.DefaultNode, "")
			if rerr == nil && nid != "" {
				resolvedNodeID = nid
				args["node_id"] = nid
			}
		}
	}

	res, err := rn.client.CallTool(ctx, toolName, args, opts)
	if err != nil {
		return nil, resolvedNodeID, err
	}
	if res.IsError {
		return nil, resolvedNodeID, &reqError{code: "TOOL_ERROR", message: res.ErrorText()}
	}
	if req.Raw {
		return res, resolvedNodeID, nil
	}
	return res.UnwrapJSON(), resolvedNodeID, nil
}

func (rn *Runner) handleRunCode(ctx context.Context, req Request) (any, string, error) {
	explicit := strings.TrimSpace(req.NodeID)
	if explicit == "" && req.Args != nil {
		if s, ok := req.Args["node_id"].(string); ok {
			explicit = strings.TrimSpace(s)
		}
	}

	nodeID, err := rn.client.ResolveNodeID(ctx, explicit, rn.opts.DefaultNode, "run_code")
	if err != nil {
		return nil, "", err
	}

	code := req.Code
	if strings.TrimSpace(code) == "" && strings.TrimSpace(req.Expr) != "" {
		code = "return (\n" + req.Expr + "\n);"
	}
	if strings.TrimSpace(code) == "" {
		return nil, nodeID, &reqError{code: "INVALID_ARGS", message: "code or expr is required for run_code"}
	}

	callArgs := map[string]any{
		"node_id": nodeID,
		"code":    code,
	}
	if req.Args != nil {
		callArgs["args"] = req.Args
	}

	opts := client.MCPOptions{Manual: req.Manual, PinnedNodeID: strings.TrimSpace(req.NodeID)}
	res, err := rn.client.CallTool(ctx, "run_code", callArgs, opts)
	if err != nil {
		return nil, nodeID, err
	}
	if res.IsError {
		return nil, nodeID, &reqError{code: "TOOL_ERROR", message: res.ErrorText()}
	}
	if req.Raw {
		return res, nodeID, nil
	}
	return res.UnwrapJSON(), nodeID, nil
}

func classifyError(err error) *ErrorDetail {
	var rerr *reqError
	if errors.As(err, &rerr) {
		return &ErrorDetail{Code: rerr.code, Message: rerr.message}
	}
	var apiErr *client.APIError
	if errors.As(err, &apiErr) {
		code := apiErr.Code
		if code == "" {
			code = fmt.Sprintf("HTTP_%d", apiErr.Status)
		}
		msg := apiErr.Message
		if msg == "" {
			msg = apiErr.Error()
		}
		return &ErrorDetail{Code: code, Message: msg}
	}
	var rpcErr *client.JSONRPCError
	if errors.As(err, &rpcErr) {
		return &ErrorDetail{
			Code:    fmt.Sprintf("RPC_%d", rpcErr.Code),
			Message: rpcErr.Message,
		}
	}
	if errors.Is(err, context.Canceled) {
		return &ErrorDetail{Code: "CANCELED", Message: err.Error()}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return &ErrorDetail{Code: "TIMEOUT", Message: err.Error()}
	}
	return &ErrorDetail{Code: "ERROR", Message: err.Error()}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func containsString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

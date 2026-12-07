package jsonl

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/uvwt/nexusdock-workers/cli/internal/client"
)

type mockServerState struct {
	mu              sync.Mutex
	mcpPaths        []string
	lastToolCall    map[string]any
	lastRuntimeReq  string
	lastNodePatch   map[string]any
	lastPolicyPost  map[string]any
	delayToolsCall  time.Duration
	concurrentCalls atomic.Int32
	maxConcurrent   atomic.Int32
}

func newMockServer(t *testing.T) (*httptest.Server, *mockServerState, *client.Client) {
	t.Helper()
	state := &mockServerState{}

	mux := http.NewServeMux()

	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Nexus-Edition", "cloud")
		w.Header().Set("X-Nexus-Version", "1.2.3")
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": "nexusdock"})
	})
	mux.HandleFunc("/ready", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ready": true})
	})
	mux.HandleFunc("/v1/auth/csrf", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "csrf_token": "csrf-test-token"})
	})
	mux.HandleFunc("/v1/system/status", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "uptime": 42})
	})
	mux.HandleFunc("/v1/system/ops", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "ops": []string{"sync"}})
	})
	mux.HandleFunc("/v1/system/usage", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "calls": 100})
	})

	// Nodes management
	mux.HandleFunc("/v1/runtime/nodes/pairing-codes", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"pairing": map[string]any{"code": "PAIR-1234", "expires_at": "2026-12-07T22:00:00Z"},
		})
	})

	mux.HandleFunc("/v1/runtime/nodes", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true,
			"nodes": []map[string]any{
				{"id": "node_alpha", "name": "Alpha", "online": true, "enabled": true, "capabilities": []string{"bash", "run_code"}},
				{"id": "node_beta", "name": "Beta", "online": false, "enabled": true, "capabilities": []string{"bash"}},
			},
		})
	})

	mux.HandleFunc("/v1/runtime/nodes/", func(w http.ResponseWriter, r *http.Request) {
		trimmed := strings.TrimPrefix(r.URL.Path, "/v1/runtime/nodes/")
		parts := strings.SplitN(trimmed, "/", 2)
		nodeID := parts[0]
		sub := ""
		if len(parts) == 2 {
			sub = parts[1]
		}

		if sub == "" {
			switch r.Method {
			case http.MethodGet:
				writeJSON(w, http.StatusOK, map[string]any{
					"ok":   true,
					"node": map[string]any{"id": nodeID, "name": "Alpha", "online": true, "enabled": true},
				})
			case http.MethodPatch:
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				state.mu.Lock()
				state.lastNodePatch = body
				state.mu.Unlock()
				name := "Alpha"
				if v, ok := body["name"].(string); ok {
					name = v
				}
				enabled := true
				if v, ok := body["enabled"].(bool); ok {
					enabled = v
				}
				writeJSON(w, http.StatusOK, map[string]any{
					"ok":   true,
					"node": map[string]any{"id": nodeID, "name": name, "online": true, "enabled": enabled},
				})
			case http.MethodDelete:
				writeJSON(w, http.StatusOK, map[string]any{"ok": true})
			default:
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			}
			return
		}

		switch sub {
		case "overview":
			writeJSON(w, http.StatusOK, map[string]any{"node_id": nodeID, "cpu": 0.25})
		case "diagnostics":
			writeJSON(w, http.StatusOK, map[string]any{"node_id": nodeID, "healthy": true})
		default:
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			state.mu.Lock()
			state.lastRuntimeReq = r.Method + " " + sub
			state.mu.Unlock()
			writeJSON(w, http.StatusOK, map[string]any{
				"node_id": nodeID,
				"method":  r.Method,
				"subpath": sub,
				"echo":    body,
			})
		}
	})

	// Tool policy
	mux.HandleFunc("/v1/settings/tools", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			state.mu.Lock()
			state.lastPolicyPost = body
			state.mu.Unlock()
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"active_profile": "default",
			"profiles":       []string{"default", "strict"},
			"tools": []map[string]any{
				{"name": "bash", "source": "node", "nodes": []string{"node_alpha"}, "available": true, "enabled": true},
			},
		})
	})

	// MCP endpoints
	mcpHandler := func(w http.ResponseWriter, r *http.Request) {
		state.mu.Lock()
		state.mcpPaths = append(state.mcpPaths, r.URL.Path)
		delay := state.delayToolsCall
		state.mu.Unlock()

		var req client.JSONRPCRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		switch req.Method {
		case "ping":
			writeJSON(w, http.StatusOK, map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{}})

		case "tools/list":
			tools := []map[string]any{
				{
					"name":        "bash",
					"title":       "Run Shell",
					"description": "Execute shell commands on a node",
					"inputSchema": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"node_id": map[string]any{"type": "string", "enum": []string{"node_alpha", "node_beta"}},
							"cmd":     map[string]any{"type": "string"},
						},
					},
				},
				{
					"name":        "run_code",
					"title":       "Run JS Code",
					"description": "Execute async JS codemode",
					"inputSchema": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"node_id": map[string]any{"type": "string", "enum": []string{"node_alpha"}},
							"code":    map[string]any{"type": "string"},
						},
					},
				},
				{
					"name":        "recall_search",
					"title":       "Recall Search",
					"description": "Search shared central recall",
					"inputSchema": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"query": map[string]any{"type": "string"},
						},
					},
				},
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"tools": tools},
			})

		case "tools/call":
			cur := state.concurrentCalls.Add(1)
			for {
				prev := state.maxConcurrent.Load()
				if cur <= prev || state.maxConcurrent.CompareAndSwap(prev, cur) {
					break
				}
			}
			if delay > 0 {
				time.Sleep(delay)
			}
			defer state.concurrentCalls.Add(-1)

			paramsMap, _ := req.Params.(map[string]any)
			toolName, _ := paramsMap["name"].(string)
			argsMap, _ := paramsMap["arguments"].(map[string]any)

			state.mu.Lock()
			state.lastToolCall = map[string]any{
				"name":      toolName,
				"arguments": argsMap,
			}
			state.mu.Unlock()

			switch toolName {
			case "agentdock_context":
				ctxPayload := map[string]any{
					"nodes": []map[string]any{
						{
							"node_id":      "node_alpha",
							"name":         "Alpha",
							"online":       true,
							"capabilities": []string{"bash", "run_code"},
						},
						{
							"node_id":      "node_beta",
							"name":         "Beta",
							"online":       true,
							"capabilities": []string{"bash"},
						},
					},
				}
				writeJSON(w, http.StatusOK, map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"structuredContent": ctxPayload,
					},
				})

			case "bash":
				if cmd, _ := argsMap["cmd"].(string); cmd == "fail" {
					writeJSON(w, http.StatusOK, map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"result": map[string]any{
							"isError": true,
							"content": []map[string]any{{"type": "text", "text": "exit status 1"}},
						},
					})
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"content": []map[string]any{
							{"type": "text", "text": `{"stdout":"hello","node":"` + strVal(argsMap["node_id"]) + `"}`},
						},
					},
				})

			case "recall_search":
				writeJSON(w, http.StatusOK, map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"structuredContent": map[string]any{
							"hits":        []string{"doc1"},
							"has_node_id": argsMap["node_id"] != nil,
						},
					},
				})

			case "run_code":
				code, _ := argsMap["code"].(string)
				if strings.Contains(code, "throw") {
					writeJSON(w, http.StatusOK, map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"result": map[string]any{
							"isError": true,
							"content": []map[string]any{{"type": "text", "text": "ReferenceError: boom"}},
						},
					})
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"structuredContent": map[string]any{
							"node_id": argsMap["node_id"],
							"code":    code,
							"args":    argsMap["args"],
						},
					},
				})

			default:
				writeJSON(w, http.StatusOK, map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32601, "message": "tool not found: " + toolName},
				})
			}

		case "custom/method":
			writeJSON(w, http.StatusOK, map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"path": r.URL.Path, "params": req.Params},
			})

		case "custom/error":
			writeJSON(w, http.StatusOK, map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"error":   map[string]any{"code": -32000, "message": "custom rpc failure"},
			})

		default:
			writeJSON(w, http.StatusOK, map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"error":   map[string]any{"code": -32601, "message": "method not found"},
			})
		}
	}

	mux.HandleFunc("/mcp", mcpHandler)
	mux.HandleFunc("/mcp/manual", mcpHandler)
	mux.HandleFunc("/mcp/manual/nodes/", mcpHandler)

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	c, err := client.New(client.Options{
		BaseURL: srv.URL,
		Token:   "test-token",
		Session: "test-session",
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}
	return srv, state, c
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func strVal(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

func decodeLines(t *testing.T, data []byte) []Response {
	t.Helper()
	rawLines := bytes.Split(bytes.TrimRight(data, "\n"), []byte("\n"))
	if len(rawLines) == 1 && len(rawLines[0]) == 0 {
		return nil
	}
	out := make([]Response, 0, len(rawLines))
	for i, line := range rawLines {
		if bytes.Contains(line, []byte("\r")) || bytes.Contains(line, []byte("\n")) {
			t.Fatalf("line %d is not single-line JSONL: %q", i, string(line))
		}
		var resp Response
		if err := json.Unmarshal(line, &resp); err != nil {
			t.Fatalf("unmarshal line %d (%q): %v", i, string(line), err)
		}
		out = append(out, resp)
	}
	return out
}

func TestSequentialAndSystemOps(t *testing.T) {
	_, _, c := newMockServer(t)
	rn := New(c, Options{Concurrency: 1})

	input := strings.Join([]string{
		"",
		"# comment line should be skipped",
		"   # indented comment",
		`{"id":1,"op":"ping"}`,
		`{"id":2,"cmd":"health"}`,
		`{"id":3,"op":"ready"}`,
		`{"id":4,"op":"status"}`,
		`{"id":5,"op":"ops"}`,
		`{"id":6,"op":"usage"}`,
		`{"id":7,"op":"context"}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := rn.Run(context.Background(), strings.NewReader(input), &out); err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	resps := decodeLines(t, out.Bytes())
	if len(resps) != 7 {
		t.Fatalf("expected 7 responses, got %d", len(resps))
	}

	expectedOps := []string{"ping", "health", "ready", "status", "ops", "usage", "context"}
	for i, wantOp := range expectedOps {
		if !resps[i].OK {
			t.Errorf("resp[%d] (%s) expected ok=true, got err=%+v", i, wantOp, resps[i].Error)
		}
		if resps[i].Op != wantOp {
			t.Errorf("resp[%d] op=%q, want %q", i, resps[i].Op, wantOp)
		}
		if int(resps[i].ID.(float64)) != i+1 {
			t.Errorf("resp[%d] id=%v, want %d (strict order)", i, resps[i].ID, i+1)
		}
	}
}

func TestInvalidJSONAndFailFast(t *testing.T) {
	_, _, c := newMockServer(t)

	// Continue on invalid JSON when FailFast=false
	t.Run("continue_on_invalid_json", func(t *testing.T) {
		rn := New(c, Options{FailFast: false})
		input := "{not valid json\n" + `{"id":"ok1","op":"ping"}` + "\n"
		var out bytes.Buffer
		if err := rn.Run(context.Background(), strings.NewReader(input), &out); err != nil {
			t.Fatalf("Run returned unexpected error: %v", err)
		}
		resps := decodeLines(t, out.Bytes())
		if len(resps) != 2 {
			t.Fatalf("expected 2 responses, got %d", len(resps))
		}
		if resps[0].OK || resps[0].Error == nil || resps[0].Error.Code != "INVALID_JSON" {
			t.Fatalf("expected INVALID_JSON on first line, got %+v", resps[0])
		}
		if !resps[1].OK || resps[1].ID != "ok1" {
			t.Fatalf("expected second line to succeed, got %+v", resps[1])
		}
	})

	// Stop on invalid JSON when FailFast=true
	t.Run("fail_fast_on_invalid_json", func(t *testing.T) {
		rn := New(c, Options{FailFast: true})
		input := "{broken\n" + `{"id":"never","op":"ping"}` + "\n"
		var out bytes.Buffer
		err := rn.Run(context.Background(), strings.NewReader(input), &out)
		if err == nil {
			t.Fatal("expected error with FailFast=true on invalid JSON")
		}
		resps := decodeLines(t, out.Bytes())
		if len(resps) != 1 {
			t.Fatalf("expected 1 response before abort, got %d", len(resps))
		}
		if resps[0].Error == nil || resps[0].Error.Code != "INVALID_JSON" {
			t.Fatalf("expected INVALID_JSON, got %+v", resps[0])
		}
	})

	// Stop on tool error when FailFast=true
	t.Run("fail_fast_on_op_error", func(t *testing.T) {
		rn := New(c, Options{FailFast: true})
		input := strings.Join([]string{
			`{"id":1,"op":"ping"}`,
			`{"id":2,"op":"tools.call","tool":"bash","node_id":"node_alpha","args":{"cmd":"fail"}}`,
			`{"id":3,"op":"ping"}`,
		}, "\n") + "\n"
		var out bytes.Buffer
		err := rn.Run(context.Background(), strings.NewReader(input), &out)
		if err == nil {
			t.Fatal("expected error with FailFast=true on failing op")
		}
		resps := decodeLines(t, out.Bytes())
		if len(resps) != 2 {
			t.Fatalf("expected 2 responses before abort, got %d", len(resps))
		}
		if !resps[0].OK {
			t.Fatalf("expected resp[0] ok, got %+v", resps[0])
		}
		if resps[1].OK || resps[1].Error == nil || resps[1].Error.Code != "TOOL_ERROR" {
			t.Fatalf("expected resp[1] TOOL_ERROR, got %+v", resps[1])
		}
	})
}

type flushRecorder struct {
	mu      sync.Mutex
	buf     bytes.Buffer
	flushes int
}

func (f *flushRecorder) Write(p []byte) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.buf.Write(p)
}

func (f *flushRecorder) Flush() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.flushes++
}

func TestConcurrentExecutionAndFlush(t *testing.T) {
	_, state, c := newMockServer(t)
	state.mu.Lock()
	state.delayToolsCall = 25 * time.Millisecond
	state.mu.Unlock()

	rn := New(c, Options{Concurrency: 4})
	var lines []string
	for i := 0; i < 8; i++ {
		lines = append(lines, `{"id":`+string(rune('1'+i))+`,"op":"tools.call","tool":"bash","node_id":"node_alpha","args":{"cmd":"echo hi"}}`)
	}
	input := strings.Join(lines, "\n") + "\n"

	fw := &flushRecorder{}
	if err := rn.Run(context.Background(), strings.NewReader(input), fw); err != nil {
		t.Fatalf("concurrent Run failed: %v", err)
	}

	resps := decodeLines(t, fw.buf.Bytes())
	if len(resps) != 8 {
		t.Fatalf("expected 8 responses, got %d", len(resps))
	}
	for i, r := range resps {
		if !r.OK {
			t.Errorf("resp[%d] failed: %+v", i, r.Error)
		}
	}
	if fw.flushes != 8 {
		t.Errorf("expected 8 immediate flushes, got %d", fw.flushes)
	}
	if state.maxConcurrent.Load() < 2 {
		t.Errorf("expected concurrent execution (>1 in flight), maxConcurrent=%d", state.maxConcurrent.Load())
	}

	// Verify *bufio.Writer is also flushed automatically
	var rawBuf bytes.Buffer
	bw := bufio.NewWriter(&rawBuf)
	if err := rn.Run(context.Background(), strings.NewReader(`{"id":"b1","op":"ping"}`+"\n"), bw); err != nil {
		t.Fatalf("bufio Run failed: %v", err)
	}
	if rawBuf.Len() == 0 {
		t.Fatal("expected bufio.Writer to be flushed immediately")
	}
}

func TestNodeManagementAndPolicyOps(t *testing.T) {
	_, state, c := newMockServer(t)
	rn := New(c, Options{DefaultNode: "node_alpha"})

	input := strings.Join([]string{
		`{"id":"n1","op":"nodes.list"}`,
		`{"id":"n2","op":"nodes.get"}`,
		`{"id":"n3","op":"nodes.pair_code"}`,
		`{"id":"n4","op":"nodes.enable","node_id":"node_beta"}`,
		`{"id":"n5","op":"nodes.disable","node_id":"node_beta"}`,
		`{"id":"n6","op":"nodes.rename","node_id":"node_beta","name":"Beta-Renamed"}`,
		`{"id":"n7","op":"nodes.overview","node_id":"node_alpha"}`,
		`{"id":"n8","op":"nodes.diagnostics","node_id":"node_alpha"}`,
		`{"id":"n9","op":"nodes.runtime","node_id":"node_alpha","method":"POST","path":"/sessions/ping","body":{"x":1}}`,
		`{"id":"n10","op":"nodes.delete","node_id":"node_beta"}`,
		`{"id":"p1","op":"policy.list"}`,
		`{"id":"p2","op":"policy.toggle","name":"bash","enabled":false}`,
		`{"id":"p3","op":"policy.save","name":"strict","replace":true}`,
		`{"id":"p4","op":"policy.activate","name":"strict"}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := rn.Run(context.Background(), strings.NewReader(input), &out); err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	resps := decodeLines(t, out.Bytes())
	if len(resps) != 14 {
		t.Fatalf("expected 14 responses, got %d", len(resps))
	}
	for _, r := range resps {
		if !r.OK {
			t.Errorf("op %s (id=%v) failed: %+v", r.Op, r.ID, r.Error)
		}
	}

	state.mu.Lock()
	runtimeReq := state.lastRuntimeReq
	policyPost := state.lastPolicyPost
	state.mu.Unlock()

	if runtimeReq != "POST sessions/ping" {
		t.Errorf("lastRuntimeReq = %q, want %q", runtimeReq, "POST sessions/ping")
	}
	if policyPost["action"] != "activate" || policyPost["name"] != "strict" {
		t.Errorf("unexpected lastPolicyPost: %+v", policyPost)
	}
}

func TestToolsOpsAndAutoInjectNodeID(t *testing.T) {
	_, _, c := newMockServer(t)
	rn := New(c, Options{DefaultNode: "node_alpha"})

	input := strings.Join([]string{
		`{"id":"tl1","op":"tools.list"}`,
		`{"id":"tl2","op":"tools.list","node_id":"node_beta"}`,
		`{"id":"tl3","op":"tools.list","search":"shell"}`,
		`{"id":"ts1","op":"tools.search","search":"recall"}`,
		`{"id":"ti1","op":"tools.inspect","tool":"bash"}`,
		`{"id":"ti2","op":"tools.inspect","tool":"nonexistent"}`,
		// Auto-injects DefaultNode for bash (which requires node_id)
		`{"id":"tc1","op":"tools.call","tool":"bash","args":{"cmd":"echo hi"}}`,
		// Does NOT inject node_id for recall_search (schema has no node_id)
		`{"id":"tc2","op":"tools.call","tool":"recall_search","args":{"query":"abc"}}`,
		// Raw=true returns full MCPToolCallResult envelope
		`{"id":"tc3","op":"tools.call","tool":"bash","node_id":"node_alpha","args":{"cmd":"echo hi"},"raw":true}`,
		// IsError=true returns ok=false with code=TOOL_ERROR
		`{"id":"tc4","op":"tools.call","tool":"bash","node_id":"node_alpha","args":{"cmd":"fail"}}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := rn.Run(context.Background(), strings.NewReader(input), &out); err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	resps := decodeLines(t, out.Bytes())
	if len(resps) != 10 {
		t.Fatalf("expected 10 responses, got %d", len(resps))
	}

	// tl1: all 3 tools
	if list, ok := resps[0].Result.([]any); !ok || len(list) != 3 {
		t.Errorf("tl1 expected 3 tools, got %#v", resps[0].Result)
	}
	// tl2: filtered to node_beta -> only bash
	if list, ok := resps[1].Result.([]any); !ok || len(list) != 1 {
		t.Errorf("tl2 expected 1 tool for node_beta, got %#v", resps[1].Result)
	}
	// tl3: search "shell" -> bash
	if list, ok := resps[2].Result.([]any); !ok || len(list) != 1 {
		t.Errorf("tl3 expected 1 tool for search=shell, got %#v", resps[2].Result)
	}
	// ts1: tools.search "recall" -> recall_search
	if list, ok := resps[3].Result.([]any); !ok || len(list) != 1 {
		t.Errorf("ts1 expected 1 tool for recall, got %#v", resps[3].Result)
	}
	// ti1: inspect bash
	if !resps[4].OK {
		t.Errorf("ti1 expected ok, got %+v", resps[4].Error)
	}
	// ti2: inspect nonexistent -> NOT_FOUND
	if resps[5].OK || resps[5].Error == nil || resps[5].Error.Code != "NOT_FOUND" {
		t.Errorf("ti2 expected NOT_FOUND, got %+v", resps[5])
	}
	// tc1: unwrapped JSON with auto-injected node_alpha
	if !resps[6].OK || resps[6].NodeID != "node_alpha" {
		t.Errorf("tc1 expected ok and node_alpha, got %+v", resps[6])
	}
	if m, ok := resps[6].Result.(map[string]any); !ok || m["node"] != "node_alpha" || m["stdout"] != "hello" {
		t.Errorf("tc1 unexpected unwrapped result: %#v", resps[6].Result)
	}
	// tc2: recall_search did not receive node_id
	if m, ok := resps[7].Result.(map[string]any); !ok || m["has_node_id"] != false {
		t.Errorf("tc2 expected has_node_id=false, got %#v", resps[7].Result)
	}
	// tc3: Raw=true returns content array
	if m, ok := resps[8].Result.(map[string]any); !ok || m["content"] == nil {
		t.Errorf("tc3 expected raw MCPToolCallResult with content, got %#v", resps[8].Result)
	}
	// tc4: IsError -> TOOL_ERROR
	if resps[9].OK || resps[9].Error == nil || resps[9].Error.Code != "TOOL_ERROR" || resps[9].Error.Message != "exit status 1" {
		t.Errorf("tc4 expected TOOL_ERROR, got %+v", resps[9])
	}
}

func TestRunCodeAndCodeMode(t *testing.T) {
	_, _, c := newMockServer(t)
	// No DefaultNode set: ResolveNodeID should auto-select node_alpha because only node_alpha has "run_code" capability!
	rn := New(c, Options{})

	input := strings.Join([]string{
		`{"id":"rc1","op":"run_code","expr":"1 + 2","args":{"x":10}}`,
		`{"id":"rc2","op":"codemode","code":"return args.y * 2;","args":{"y":21}}`,
		`{"id":"rc3","op":"run_code","code":"throw new Error('boom')"}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := rn.Run(context.Background(), strings.NewReader(input), &out); err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	resps := decodeLines(t, out.Bytes())
	if len(resps) != 3 {
		t.Fatalf("expected 3 responses, got %d", len(resps))
	}

	// rc1: expr wrapped as "return (\n1 + 2\n);" and resolved to node_alpha
	if !resps[0].OK || resps[0].NodeID != "node_alpha" {
		t.Fatalf("rc1 failed: %+v", resps[0])
	}
	m0, _ := resps[0].Result.(map[string]any)
	wantWrapped := "return (\n1 + 2\n);"
	if m0["code"] != wantWrapped {
		t.Errorf("rc1 code = %q, want %q", m0["code"], wantWrapped)
	}
	if m0["node_id"] != "node_alpha" {
		t.Errorf("rc1 node_id = %v, want node_alpha", m0["node_id"])
	}

	// rc2: codemode alias
	if !resps[1].OK || resps[1].NodeID != "node_alpha" {
		t.Fatalf("rc2 failed: %+v", resps[1])
	}
	m1, _ := resps[1].Result.(map[string]any)
	if m1["code"] != "return args.y * 2;" {
		t.Errorf("rc2 code = %q", m1["code"])
	}

	// rc3: tool error
	if resps[2].OK || resps[2].Error == nil || resps[2].Error.Code != "TOOL_ERROR" {
		t.Fatalf("rc3 expected TOOL_ERROR, got %+v", resps[2])
	}
}

func TestMCPRaw(t *testing.T) {
	_, state, c := newMockServer(t)
	rn := New(c, Options{})

	input := strings.Join([]string{
		`{"id":"m1","op":"mcp.raw","method":"custom/method","params":{"a":1}}`,
		`{"id":"m2","op":"mcp.raw","method":"custom/method","params":{"b":2},"manual":true,"node_id":"node_alpha"}`,
		`{"id":"m3","op":"mcp.raw","method":"custom/method","manual":true,"raw":true}`,
		`{"id":"m4","op":"mcp.raw","method":"custom/error"}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := rn.Run(context.Background(), strings.NewReader(input), &out); err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	resps := decodeLines(t, out.Bytes())
	if len(resps) != 4 {
		t.Fatalf("expected 4 responses, got %d", len(resps))
	}

	if !resps[0].OK {
		t.Fatalf("m1 failed: %+v", resps[0].Error)
	}
	if m, ok := resps[0].Result.(map[string]any); !ok || m["path"] != "/mcp" {
		t.Errorf("m1 expected /mcp, got %#v", resps[0].Result)
	}

	if !resps[1].OK {
		t.Fatalf("m2 failed: %+v", resps[1].Error)
	}
	if m, ok := resps[1].Result.(map[string]any); !ok || m["path"] != "/mcp/manual/nodes/node_alpha" {
		t.Errorf("m2 expected /mcp/manual/nodes/node_alpha, got %#v", resps[1].Result)
	}

	if !resps[2].OK {
		t.Fatalf("m3 failed: %+v", resps[2].Error)
	}
	if m, ok := resps[2].Result.(map[string]any); !ok || m["jsonrpc"] != "2.0" {
		t.Errorf("m3 raw=true expected full JSONRPCResponse, got %#v", resps[2].Result)
	}

	if resps[3].OK || resps[3].Error == nil || resps[3].Error.Code != "RPC_-32000" {
		t.Errorf("m4 expected RPC_-32000, got %+v", resps[3])
	}

	state.mu.Lock()
	paths := append([]string(nil), state.mcpPaths...)
	state.mu.Unlock()
	if len(paths) != 4 || paths[0] != "/mcp" || paths[1] != "/mcp/manual/nodes/node_alpha" || paths[2] != "/mcp/manual" {
		t.Errorf("unexpected mcpPaths: %v", paths)
	}
}

func TestConcurrentFailFast(t *testing.T) {
	_, _, c := newMockServer(t)
	rn := New(c, Options{Concurrency: 3, FailFast: true})

	input := strings.Join([]string{
		`{"id":1,"op":"tools.call","tool":"bash","node_id":"node_alpha","args":{"cmd":"fail"}}`,
		`{"id":2,"op":"ping"}`,
		`{"id":3,"op":"ping"}`,
	}, "\n") + "\n"

	err := rn.Run(context.Background(), strings.NewReader(input), io.Discard)
	if err == nil {
		t.Fatal("expected error in concurrent FailFast mode")
	}
}

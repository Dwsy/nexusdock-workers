package codemode

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/uvwt/nexusdock-workers/cli/internal/client"
)

func TestTemplatesAndGetTemplate(t *testing.T) {
	all := Templates()
	if len(all) < 5 {
		t.Fatalf("expected at least 5 templates, got %d", len(all))
	}

	required := []string{"batch-read", "parallel-bash", "repo-scan", "mcp-call", "node-health"}
	seen := map[string]bool{}
	for _, tpl := range all {
		if tpl.Name == "" || tpl.Description == "" || strings.TrimSpace(tpl.Code) == "" {
			t.Fatalf("template %+v has empty required metadata", tpl)
		}
		seen[tpl.Name] = true
	}
	for _, name := range required {
		if !seen[name] {
			t.Errorf("missing required built-in template %q", name)
		}
		got, ok := GetTemplate(strings.ToUpper(name))
		if !ok {
			t.Errorf("GetTemplate(%q) returned false", strings.ToUpper(name))
			continue
		}
		if got.Name != name {
			t.Errorf("GetTemplate(%q).Name = %q, want %q", name, got.Name, name)
		}
	}

	if _, ok := GetTemplate("does-not-exist"); ok {
		t.Error("expected unknown template lookup to return false")
	}

	// Ensure returned ExampleArgs are cloned so mutations don't affect internal templates.
	tpl, ok := GetTemplate("batch-read")
	if !ok {
		t.Fatal("batch-read template not found")
	}
	tpl.ExampleArgs["injected"] = true
	tpl2, _ := GetTemplate("batch-read")
	if _, leaked := tpl2.ExampleArgs["injected"]; leaked {
		t.Error("mutating returned TemplateInfo.ExampleArgs mutated internal state")
	}
}

func TestParseKVArg(t *testing.T) {
	tests := []struct {
		name        string
		raw         string
		forceString bool
		wantKey     string
		wantVal     any
		wantErr     bool
	}{
		{name: "number", raw: "limit=42", wantKey: "limit", wantVal: float64(42)},
		{name: "float", raw: "ratio=3.14", wantKey: "ratio", wantVal: float64(3.14)},
		{name: "bool true", raw: "verbose=true", wantKey: "verbose", wantVal: true},
		{name: "bool false", raw: "dry=false", wantKey: "dry", wantVal: false},
		{name: "null", raw: "opt=null", wantKey: "opt", wantVal: nil},
		{name: "array", raw: `paths=["a.go","b.go"]`, wantKey: "paths", wantVal: []any{"a.go", "b.go"}},
		{name: "object", raw: `meta={"k":1}`, wantKey: "meta", wantVal: map[string]any{"k": float64(1)}},
		{name: "quoted string", raw: `msg="hello"`, wantKey: "msg", wantVal: "hello"},
		{name: "plain string", raw: "path=/tmp/foo.txt", wantKey: "path", wantVal: "/tmp/foo.txt"},
		{name: "value with equals", raw: "filter=a=b=c", wantKey: "filter", wantVal: "a=b=c"},
		{name: "empty value", raw: "empty=", wantKey: "empty", wantVal: ""},
		{name: "force string number", raw: "id=0042", forceString: true, wantKey: "id", wantVal: "0042"},
		{name: "force string bool", raw: "flag=true", forceString: true, wantKey: "flag", wantVal: "true"},
		{name: "force string array", raw: "arr=[1,2]", forceString: true, wantKey: "arr", wantVal: "[1,2]"},
		{name: "missing equals", raw: "noequals", wantErr: true},
		{name: "empty key", raw: "=value", wantErr: true},
		{name: "whitespace key", raw: "   =value", wantErr: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			k, v, err := ParseKVArg(tc.raw, tc.forceString)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error for %q, got key=%q val=%#v", tc.raw, k, v)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if k != tc.wantKey {
				t.Errorf("key = %q, want %q", k, tc.wantKey)
			}
			if !reflect.DeepEqual(v, tc.wantVal) {
				t.Errorf("val = %#v (%T), want %#v (%T)", v, v, tc.wantVal, tc.wantVal)
			}
		})
	}
}

func TestBuildRequestSourcesAndArgs(t *testing.T) {
	dir := t.TempDir()

	prelude1 := filepath.Join(dir, "p1.js")
	prelude2 := filepath.Join(dir, "p2.js")
	scriptFile := filepath.Join(dir, "main.js")
	argsFile := filepath.Join(dir, "args.json")

	if err := os.WriteFile(prelude1, []byte("const helperA = 1;"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(prelude2, []byte("const helperB = 2;"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(scriptFile, []byte("return helperA + helperB + args.n;"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(argsFile, []byte(`{"a":1,"b":"from-file","c":"from-file","d":"from-file"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// File + preludes + full args precedence chain
	req, err := BuildRequest(Options{
		DefaultNode:  "node_default",
		File:         scriptFile,
		PreludeFiles: []string{prelude1, prelude2},
		ArgsFile:     argsFile,
		ArgsJSON:     `{"b":"from-json","c":"from-json"}`,
		KVArgs:       []string{"c=123", "arr=[1,2]"},
		StrArgs:      []string{"d=999"},
	})
	if err != nil {
		t.Fatalf("BuildRequest failed: %v", err)
	}
	if req.NodeID != "node_default" {
		t.Errorf("NodeID = %q, want node_default", req.NodeID)
	}
	wantCode := "const helperA = 1;\n\nconst helperB = 2;\n\nreturn helperA + helperB + args.n;"
	if req.Code != wantCode {
		t.Errorf("Code = %q, want %q", req.Code, wantCode)
	}
	wantArgs := map[string]any{
		"a":   float64(1),
		"b":   "from-json",
		"c":   float64(123),
		"d":   "999",
		"arr": []any{float64(1), float64(2)},
	}
	if !reflect.DeepEqual(req.Args, wantArgs) {
		t.Errorf("Args = %#v, want %#v", req.Args, wantArgs)
	}

	// Stdin + Expr wrapping + explicit NodeID overriding DefaultNode
	reqExpr, err := BuildRequest(Options{
		NodeID:       "node_explicit",
		DefaultNode:  "node_default",
		File:         "-",
		Stdin:        strings.NewReader("await tools.list_dir({ path: args.dir })"),
		Expr:         true,
		PreludeFiles: []string{prelude1},
		KVArgs:       []string{"dir=/tmp"},
	})
	if err != nil {
		t.Fatalf("BuildRequest stdin+expr failed: %v", err)
	}
	if reqExpr.NodeID != "node_explicit" {
		t.Errorf("NodeID = %q, want node_explicit", reqExpr.NodeID)
	}
	wantExprCode := "const helperA = 1;\n\nreturn (\nawait tools.list_dir({ path: args.dir })\n);"
	if reqExpr.Code != wantExprCode {
		t.Errorf("Expr Code = %q, want %q", reqExpr.Code, wantExprCode)
	}

	// Template source
	reqTpl, err := BuildRequest(Options{
		Template: "node-health",
	})
	if err != nil {
		t.Fatalf("BuildRequest template failed: %v", err)
	}
	if !strings.Contains(reqTpl.Code, "agentdock_context") {
		t.Errorf("expected node-health template code to call agentdock_context, got %q", reqTpl.Code)
	}
}

func TestBuildRequestErrors(t *testing.T) {
	cases := []struct {
		name string
		opts Options
	}{
		{name: "no source", opts: Options{}},
		{name: "multiple sources", opts: Options{Code: "return 1;", Template: "node-health"}},
		{name: "unknown template", opts: Options{Template: "nope"}},
		{name: "stdin nil", opts: Options{File: "-"}},
		{name: "both stdin", opts: Options{File: "-", ArgsFile: "-", Stdin: strings.NewReader("{}")}},
		{name: "empty stdin code", opts: Options{File: "-", Stdin: strings.NewReader("   \n\t ")}},
		{name: "invalid args json", opts: Options{Code: "return 1;", ArgsJSON: "{bad"}},
		{name: "non-object args json", opts: Options{Code: "return 1;", ArgsJSON: "[1,2,3]"}},
		{name: "invalid kv arg", opts: Options{Code: "return 1;", KVArgs: []string{"broken"}}},
		{name: "missing prelude", opts: Options{Code: "return 1;", PreludeFiles: []string{"/nonexistent/prelude.js"}}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := BuildRequest(tc.opts); err == nil {
				t.Fatalf("expected error for case %q, got nil", tc.name)
			}
		})
	}
}

func TestExecuteExplicitNodeAndStructuredResult(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/mcp" {
			t.Errorf("unexpected path %s", r.URL.Path)
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		calls.Add(1)
		var rpcReq struct {
			ID     any    `json:"id"`
			Method string `json:"method"`
			Params struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			} `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&rpcReq); err != nil {
			t.Fatalf("decode rpc req: %v", err)
		}
		if rpcReq.Method != "tools/call" || rpcReq.Params.Name != "run_code" {
			t.Fatalf("unexpected rpc call: method=%s name=%s", rpcReq.Method, rpcReq.Params.Name)
		}
		if rpcReq.Params.Arguments["node_id"] != "node_abc123" {
			t.Errorf("node_id = %v, want node_abc123", rpcReq.Params.Arguments["node_id"])
		}
		if rpcReq.Params.Arguments["code"] != "return args.x + 1;" {
			t.Errorf("code = %v", rpcReq.Params.Arguments["code"])
		}
		argsMap, _ := rpcReq.Params.Arguments["args"].(map[string]any)
		if argsMap["x"] != float64(41) {
			t.Errorf("args.x = %v, want 41", argsMap["x"])
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      rpcReq.ID,
			"result": map[string]any{
				"structuredContent": map[string]any{"answer": 42},
				"content": []map[string]any{
					{"type": "text", "text": `{"answer":42}`},
				},
			},
		})
	}))
	defer srv.Close()

	c, err := client.New(client.Options{BaseURL: srv.URL, Token: "test-token"})
	if err != nil {
		t.Fatal(err)
	}

	res, err := Execute(context.Background(), c, &Request{
		NodeID: "node_abc123",
		Code:   "return args.x + 1;",
		Args:   map[string]any{"x": 41},
	}, "")
	if err != nil {
		t.Fatalf("Execute failed: %v", err)
	}
	if calls.Load() != 1 {
		t.Errorf("expected 1 RPC call, got %d", calls.Load())
	}
	if res.NodeID != "node_abc123" {
		t.Errorf("NodeID = %q, want node_abc123", res.NodeID)
	}
	if res.IsError || res.Error != "" {
		t.Errorf("unexpected error result: isError=%v err=%q", res.IsError, res.Error)
	}
	if res.ElapsedMS < 0 {
		t.Errorf("ElapsedMS = %d, want >= 0", res.ElapsedMS)
	}
	var payload map[string]int
	if err := json.Unmarshal(res.Data, &payload); err != nil {
		t.Fatalf("unmarshal res.Data: %v", err)
	}
	if payload["answer"] != 42 {
		t.Errorf("answer = %d, want 42", payload["answer"])
	}
}

func TestExecuteAutoResolveNodeIDAndToolError(t *testing.T) {
	var sawContext, sawRunCode bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var rpcReq struct {
			ID     any    `json:"id"`
			Method string `json:"method"`
			Params struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			} `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&rpcReq); err != nil {
			t.Fatalf("decode rpc req: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")

		switch rpcReq.Params.Name {
		case "agentdock_context":
			sawContext = true
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      rpcReq.ID,
				"result": map[string]any{
					"structuredContent": map[string]any{
						"nodes": []map[string]any{
							{
								"node_id":      "node_offline",
								"name":         "old-box",
								"online":       false,
								"capabilities": []string{"run_code"},
							},
							{
								"node_id":      "node_auto99",
								"name":         "mac-studio",
								"online":       true,
								"capabilities": []string{"bash", "run_code"},
							},
						},
					},
				},
			})
		case "run_code":
			sawRunCode = true
			if rpcReq.Params.Arguments["node_id"] != "node_auto99" {
				t.Errorf("resolved node_id = %v, want node_auto99", rpcReq.Params.Arguments["node_id"])
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      rpcReq.ID,
				"result": map[string]any{
					"isError": true,
					"content": []map[string]any{
						{"type": "text", "text": "ReferenceError: boom is not defined"},
					},
				},
			})
		default:
			t.Fatalf("unexpected tool call %q", rpcReq.Params.Name)
		}
	}))
	defer srv.Close()

	c, err := client.New(client.Options{BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}

	res, err := Execute(context.Background(), c, &Request{
		Code: "return boom;",
	}, "")
	if err != nil {
		t.Fatalf("Execute returned unexpected transport error: %v", err)
	}
	if !sawContext || !sawRunCode {
		t.Fatalf("expected both agentdock_context (%v) and run_code (%v) calls", sawContext, sawRunCode)
	}
	if res.NodeID != "node_auto99" {
		t.Errorf("NodeID = %q, want node_auto99", res.NodeID)
	}
	if !res.IsError {
		t.Error("expected IsError=true")
	}
	if !strings.Contains(res.Error, "ReferenceError: boom is not defined") {
		t.Errorf("Error = %q, expected ReferenceError message", res.Error)
	}
}

func TestExecuteValidationAndRPCError(t *testing.T) {
	if _, err := Execute(context.Background(), nil, &Request{Code: "return 1;"}, ""); err == nil {
		t.Error("expected error for nil client")
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"error": map[string]any{
				"code":    -32602,
				"message": "invalid params",
			},
		})
	}))
	defer srv.Close()

	c, err := client.New(client.Options{BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Execute(context.Background(), c, nil, ""); err == nil {
		t.Error("expected error for nil request")
	}
	if _, err := Execute(context.Background(), c, &Request{NodeID: "node_1", Code: "  "}, ""); err == nil {
		t.Error("expected error for empty code")
	}
	if _, err := Execute(context.Background(), c, &Request{NodeID: "node_1", Code: "return 1;"}, ""); err == nil {
		t.Error("expected error on JSON-RPC error response")
	}
}

func TestRenderToolsDTS(t *testing.T) {
	tools := []client.MCPToolDefinition{
		{
			Name:        "run_code",
			Description: "Run JS",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"node_id":{"type":"string","enum":["node_1"]},"code":{"type":"string"}},"required":["node_id","code"]}`),
		},
		{
			Name:        "read_file",
			Description: "Read a UTF-8 file slice.\nSecond line ignored.",
			InputSchema: json.RawMessage(`{
				"type": "object",
				"properties": {
					"node_id": {"type": "string", "enum": ["node_1", "node_2"]},
					"path": {"type": "string"},
					"start_line": {"type": "integer"},
					"max_bytes": {"type": "number"}
				},
				"required": ["node_id", "path"]
			}`),
		},
		{
			Name:        "only_on_node2",
			Description: "Node 2 exclusive tool",
			InputSchema: json.RawMessage(`{
				"type": "object",
				"properties": {
					"node_id": {"type": "string", "enum": ["node_2"]},
					"flag": {"type": "boolean"}
				},
				"required": ["node_id"]
			}`),
		},
		{
			Name:        "agentdock_context",
			Description: "Global context tool",
			InputSchema: json.RawMessage(`{"type":"object","properties":{}}`),
		},
		{
			Name:        "unlisted_node_tool",
			Description: "Requires node_id but has no enum providers",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"node_id":{"type":"string"},"x":{"type":"string"}}}`),
		},
		{
			Name:        "recall-search",
			Description: "Search recall",
			InputSchema: json.RawMessage(`{
				"type": "object",
				"properties": {
					"query": {"type": "string"},
					"kind": {"type": "string", "enum": ["all", "markdown", "card"]},
					"tags": {"type": "array", "items": {"type": "string"}},
					"meta": {"type": "object", "properties": {"exact": {"type": "boolean"}}, "required": ["exact"]}
				},
				"required": ["query"]
			}`),
		},
	}

	dts := RenderToolsDTS(tools, "node_1")

	if !strings.HasPrefix(dts, "declare const tools: {\n") {
		t.Fatalf("unexpected header in DTS:\n%s", dts)
	}
	if strings.Contains(dts, "run_code") {
		t.Errorf("run_code must be skipped:\n%s", dts)
	}
	if strings.Contains(dts, "only_on_node2") {
		t.Errorf("only_on_node2 should be filtered out for node_1:\n%s", dts)
	}
	if strings.Contains(dts, "unlisted_node_tool") {
		t.Errorf("unlisted_node_tool should be filtered out when node_id is required without matching provider:\n%s", dts)
	}
	if strings.Contains(dts, "node_id") {
		t.Errorf("node_id property should be excluded from rendered signatures:\n%s", dts)
	}

	expectedSnippets := []string{
		"agentdock_context(args?: Record<string, any>): Promise<any>;",
		`read_file(args: { max_bytes?: number; path: string; start_line?: number }): Promise<any>;`,
		`"recall-search"(args: { kind?: "all" | "markdown" | "card"; meta?: { exact: boolean }; query: string; tags?: string[] }): Promise<any>;`,
	}
	for _, want := range expectedSnippets {
		if !strings.Contains(dts, want) {
			t.Errorf("DTS missing expected snippet %q\nfull output:\n%s", want, dts)
		}
	}

	// When nodeID == "", all tools except run_code should be rendered.
	allDTS := RenderToolsDTS(tools, "")
	if !strings.Contains(allDTS, "only_on_node2") || !strings.Contains(allDTS, "unlisted_node_tool") {
		t.Errorf("expected all non-run_code tools when nodeID is empty:\n%s", allDTS)
	}
	if strings.Contains(allDTS, "run_code") {
		t.Errorf("run_code must still be skipped when nodeID is empty:\n%s", allDTS)
	}
}

package cli_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/uvwt/nexusdock-workers/cli/internal/cli"
)

func newMockNexusServer(t *testing.T) *httptest.Server {
	t.Helper()

	nodeEnabled := true
	nodeName := "MacBook-Pro"
	activeProfile := "default"

	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Nexus-Edition", "workers")
		w.Header().Set("X-Nexus-Version", "0.1.0-workers")

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "service": "nexusdock"})
			return

		case r.Method == http.MethodPost && r.URL.Path == "/v1/auth/login":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["username"] != "admin" || body["password"] != "secret" {
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "UNAUTHORIZED", "message": "bad credentials"}})
				return
			}
			http.SetCookie(w, &http.Cookie{Name: "nexus_session", Value: "sess_test_123", Path: "/"})
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok": true,
				"session": map[string]any{
					"id":         "s1",
					"userId":     "u1",
					"username":   "admin",
					"csrf_token": "csrf_test_123",
				},
			})
			return

		case r.Method == http.MethodGet && r.URL.Path == "/v1/auth/csrf":
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "csrf_token": "csrf_test_123"})
			return

		case r.Method == http.MethodGet && r.URL.Path == "/v1/settings/mcp-token":
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "token": "nx_mcp_token_abc123"})
			return

		case r.Method == http.MethodGet && r.URL.Path == "/v1/runtime/nodes":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok": true,
				"nodes": []map[string]any{
					{
						"id":           "node_111",
						"name":         nodeName,
						"os":           "darwin",
						"arch":         "arm64",
						"version":      "1.1.4",
						"online":       true,
						"enabled":      nodeEnabled,
						"capabilities": []string{"bash", "list_dir", "read_file", "run_code"},
					},
				},
			})
			return

		case r.Method == http.MethodPatch && r.URL.Path == "/v1/runtime/nodes/node_111":
			if r.Header.Get("X-CSRF-Token") != "csrf_test_123" {
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "CSRF_FAILED", "message": "invalid csrf"}})
				return
			}
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if v, ok := body["enabled"].(bool); ok {
				nodeEnabled = v
			}
			if v, ok := body["name"].(string); ok {
				nodeName = v
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok": true,
				"node": map[string]any{
					"id":      "node_111",
					"name":    nodeName,
					"online":  true,
					"enabled": nodeEnabled,
				},
			})
			return

		case r.Method == http.MethodPost && r.URL.Path == "/v1/runtime/nodes/pairing-codes":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":      true,
				"pairing": map[string]any{"code": "pair_xyz999", "expires_at": "2026-12-07T21:00:00Z"},
			})
			return

		case r.Method == http.MethodGet && r.URL.Path == "/v1/settings/tools":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"active_profile": activeProfile,
				"profiles":       []string{"default", "readonly"},
				"tools": []map[string]any{
					{"name": "bash", "source": "node", "nodes": []string{"MacBook-Pro"}, "available": true, "enabled": true},
					{"name": "run_code", "source": "node", "nodes": []string{"MacBook-Pro"}, "available": true, "enabled": true},
				},
			})
			return

		case r.Method == http.MethodPost && r.URL.Path == "/v1/settings/tools":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["action"] == "activate" {
				activeProfile, _ = body["name"].(string)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"active_profile": activeProfile,
				"profiles":       []string{"default", "readonly"},
				"tools":          []map[string]any{},
			})
			return

		case r.Method == http.MethodPost && r.URL.Path == "/mcp":
			var rpc struct {
				ID     any            `json:"id"`
				Method string         `json:"method"`
				Params map[string]any `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&rpc)
			switch rpc.Method {
			case "tools/list":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result": map[string]any{
						"tools": []map[string]any{
							{
								"name":        "bash",
								"description": "Run a shell command",
								"inputSchema": map[string]any{
									"type": "object",
									"properties": map[string]any{
										"node_id": map[string]any{"type": "string", "enum": []string{"node_111"}},
										"cmd":     map[string]any{"type": "string"},
									},
									"required": []string{"node_id", "cmd"},
								},
							},
							{
								"name":        "run_code",
								"description": "Run async JS code",
								"inputSchema": map[string]any{
									"type": "object",
									"properties": map[string]any{
										"node_id": map[string]any{"type": "string", "enum": []string{"node_111"}},
										"code":    map[string]any{"type": "string"},
										"args":    map[string]any{"type": "object"},
									},
									"required": []string{"node_id", "code"},
								},
							},
						},
					},
				})
				return

			case "tools/call":
				name, _ := rpc.Params["name"].(string)
				args, _ := rpc.Params["arguments"].(map[string]any)
				switch name {
				case "agentdock_context":
					payload, _ := json.Marshal(map[string]any{
						"nodes": []map[string]any{
							{
								"node_id":      "node_111",
								"name":         nodeName,
								"online":       true,
								"os":           "darwin",
								"arch":         "arm64",
								"version":      "1.1.4",
								"capabilities": []string{"bash", "list_dir", "read_file", "run_code"},
							},
						},
					})
					_ = json.NewEncoder(w).Encode(map[string]any{
						"jsonrpc": "2.0",
						"id":      rpc.ID,
						"result":  map[string]any{"content": []map[string]any{{"type": "text", "text": string(payload)}}},
					})
					return

				case "bash":
					payload, _ := json.Marshal(map[string]any{
						"node_id": args["node_id"],
						"cmd":     args["cmd"],
						"stdout":  "hello from node\n",
					})
					_ = json.NewEncoder(w).Encode(map[string]any{
						"jsonrpc": "2.0",
						"id":      rpc.ID,
						"result":  map[string]any{"content": []map[string]any{{"type": "text", "text": string(payload)}}},
					})
					return

				case "run_code":
					payload, _ := json.Marshal(map[string]any{
						"node_id": args["node_id"],
						"code":    args["code"],
						"args":    args["args"],
						"value":   42,
					})
					_ = json.NewEncoder(w).Encode(map[string]any{
						"jsonrpc": "2.0",
						"id":      rpc.ID,
						"result":  map[string]any{"content": []map[string]any{{"type": "text", "text": string(payload)}}},
					})
					return
				}
			}
		}

		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "NOT_FOUND", "message": r.URL.Path}})
	}))
}

func runCLI(t *testing.T, stdin string, args ...string) (int, string, string) {
	t.Helper()
	var out, errBuf bytes.Buffer
	app := cli.New(strings.NewReader(stdin), &out, &errBuf)
	code := app.Run(context.Background(), args)
	return code, out.String(), errBuf.String()
}

func TestCLIEndToEnd_ManageToolsCodemodeJSONL(t *testing.T) {
	srv := newMockNexusServer(t)
	defer srv.Close()

	tmpDir := t.TempDir()
	cfgPath := filepath.Join(tmpDir, "config.json")

	// 1. config set + login (persists session + MCP token)
	code, _, stderr := runCLI(t, "", "--config", cfgPath, "config", "set", "--url", srv.URL)
	if code != 0 {
		t.Fatalf("config set failed (%d): %s", code, stderr)
	}
	code, stdout, stderr := runCLI(t, "", "--config", cfgPath, "--json", "login", "--username", "admin", "--password", "secret")
	if code != 0 {
		t.Fatalf("login failed (%d): %s", code, stderr)
	}
	if !strings.Contains(stdout, `"token_saved": true`) {
		t.Fatalf("expected token_saved=true, got: %s", stdout)
	}

	// 2. health
	code, stdout, stderr = runCLI(t, "", "--config", cfgPath, "--json", "health")
	if code != 0 || !strings.Contains(stdout, `"edition": "workers"`) {
		t.Fatalf("health failed (%d): stdout=%s stderr=%s", code, stdout, stderr)
	}

	// 3. nodes list + disable + rename + pair-code
	code, stdout, stderr = runCLI(t, "", "--config", cfgPath, "--jsonl", "nodes", "list")
	if code != 0 || !strings.Contains(stdout, `"id":"node_111"`) {
		t.Fatalf("nodes list failed (%d): stdout=%s stderr=%s", code, stdout, stderr)
	}
	code, stdout, stderr = runCLI(t, "", "--config", cfgPath, "--json", "nodes", "disable", "node_111")
	if code != 0 || !strings.Contains(stdout, `"enabled": false`) {
		t.Fatalf("nodes disable failed (%d): stdout=%s stderr=%s", code, stdout, stderr)
	}
	code, stdout, stderr = runCLI(t, "", "--config", cfgPath, "--json", "nodes", "pair-code")
	if code != 0 || !strings.Contains(stdout, `"pair_xyz999"`) {
		t.Fatalf("nodes pair-code failed (%d): stdout=%s stderr=%s", code, stdout, stderr)
	}

	// 4. policy list + activate
	code, stdout, stderr = runCLI(t, "", "--config", cfgPath, "--json", "policy", "activate", "readonly")
	if code != 0 || !strings.Contains(stdout, `"active_profile": "readonly"`) {
		t.Fatalf("policy activate failed (%d): stdout=%s stderr=%s", code, stdout, stderr)
	}

	// 5. tools list + inspect + call (auto-resolving node_id)
	code, stdout, stderr = runCLI(t, "", "--config", cfgPath, "--jsonl", "tools", "list")
	if code != 0 || !strings.Contains(stdout, `"name":"run_code"`) {
		t.Fatalf("tools list failed (%d): stdout=%s stderr=%s", code, stdout, stderr)
	}
	code, stdout, stderr = runCLI(t, "", "--config", cfgPath, "--json", "call", "bash", "--arg", "cmd=echo hi")
	if code != 0 || !strings.Contains(stdout, `"hello from node\n"`) || !strings.Contains(stdout, `"node_111"`) || !strings.Contains(stdout, `"echo hi"`) {
		t.Fatalf("tools call failed (%d): stdout=%s stderr=%s", code, stdout, stderr)
	}

	// 6. codemode: --expr, --arg, --dry-run, file, templates, schema
	code, stdout, stderr = runCLI(t, "", "--config", cfgPath, "--json", "run", "-e", "await tools.bash({cmd: args.c})", "--arg", "c=uname -a", "--arg", "n=3")
	if code != 0 {
		t.Fatalf("codemode run failed (%d): stderr=%s", code, stderr)
	}
	var cmOut map[string]any
	if err := json.Unmarshal([]byte(stdout), &cmOut); err != nil {
		t.Fatalf("unmarshal codemode output: %v\n%s", err, stdout)
	}
	if cmOut["node_id"] != "node_111" || !strings.Contains(cmOut["code"].(string), "return (") {
		t.Fatalf("unexpected codemode output: %+v", cmOut)
	}

	// codemode schema (DTS output)
	code, stdout, stderr = runCLI(t, "", "--config", cfgPath, "codemode", "schema", "--node", "node_111")
	if code != 0 || !strings.Contains(stdout, "declare const tools") || !strings.Contains(stdout, "bash(") {
		t.Fatalf("codemode schema failed (%d): stdout=%s stderr=%s", code, stdout, stderr)
	}

	// codemode from file + --dry-run
	scriptPath := filepath.Join(tmpDir, "job.js")
	if err := os.WriteFile(scriptPath, []byte("return args.x + 1;"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, stdout, stderr = runCLI(t, "", "--config", cfgPath, "run", "-f", scriptPath, "--arg", "x=41", "--dry-run")
	if code != 0 || !strings.Contains(stdout, `"return args.x + 1;"`) || !strings.Contains(stdout, `"x": 41`) {
		t.Fatalf("codemode dry-run failed (%d): stdout=%s stderr=%s", code, stdout, stderr)
	}

	// 7. JSONL interactive/batch mode (piped stdin -> stdout)
	jsonlInput := strings.Join([]string{
		`# comment line`,
		`{"id":"1","op":"health"}`,
		`{"id":"2","op":"tools.call","tool":"bash","args":{"cmd":"pwd"}}`,
		`{"id":"3","op":"run_code","expr":"await tools.list_dir({path: args.p})","args":{"p":"."}}`,
		`{not-valid-json`,
		`{"id":"4","op":"nodes.list"}`,
	}, "\n") + "\n"

	code, stdout, stderr = runCLI(t, jsonlInput, "--config", cfgPath, "jsonl")
	if code != 0 {
		t.Fatalf("jsonl mode failed (%d): stderr=%s", code, stderr)
	}
	lines := strings.Split(strings.TrimSpace(stdout), "\n")
	if len(lines) != 5 {
		t.Fatalf("expected 5 JSONL output lines, got %d:\n%s", len(lines), stdout)
	}
	// Line 4 should be INVALID_JSON error without aborting line 5.
	if !strings.Contains(lines[3], `"INVALID_JSON"`) {
		t.Fatalf("expected INVALID_JSON on line 4, got: %s", lines[3])
	}
	if !strings.Contains(lines[4], `"ok":true`) || !strings.Contains(lines[4], `"node_111"`) {
		t.Fatalf("expected nodes.list ok on line 5, got: %s", lines[4])
	}
}

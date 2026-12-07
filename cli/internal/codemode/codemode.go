package codemode

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/uvwt/nexusdock-workers/cli/internal/client"
)

// Options configures how a run_code request is constructed.
type Options struct {
	NodeID       string
	DefaultNode  string
	Code         string
	File         string
	Expr         bool
	PreludeFiles []string
	Template     string
	ArgsJSON     string
	ArgsFile     string
	KVArgs       []string
	StrArgs      []string
	Stdin        io.Reader
	DryRun       bool
}

// Request is the normalized payload sent to the MCP run_code tool.
type Request struct {
	NodeID string         `json:"node_id,omitempty"`
	Code   string         `json:"code"`
	Args   map[string]any `json:"args"`
}

// Result is the structured outcome of executing a run_code request.
type Result struct {
	NodeID    string                    `json:"node_id"`
	ElapsedMS int64                     `json:"elapsed_ms"`
	RawResult *client.MCPToolCallResult `json:"raw_result,omitempty"`
	Data      json.RawMessage           `json:"data,omitempty"`
	IsError   bool                      `json:"is_error,omitempty"`
	Error     string                    `json:"error,omitempty"`
}

// TemplateInfo describes a built-in run_code JavaScript template.
type TemplateInfo struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Code        string         `json:"code"`
	ExampleArgs map[string]any `json:"example_args,omitempty"`
}

var builtinTemplates = []TemplateInfo{
	{
		Name:        "batch-read",
		Description: "Read multiple files in parallel and return their contents or per-file errors",
		Code: `const paths = Array.isArray(args.paths) ? args.paths : [];
if (paths.length === 0) {
  throw new Error("args.paths must be a non-empty array of file paths");
}
const maxBytes = typeof args.max_bytes === "number" ? args.max_bytes : undefined;
const results = await Promise.all(
  paths.map(async (path) => {
    try {
      const params = maxBytes ? { path, max_bytes: maxBytes } : { path };
      const res = await tools.read_file(params);
      return {
        path,
        content: res.content,
        size_bytes: res.size_bytes,
        truncated: Boolean(res.truncated),
      };
    } catch (err) {
      return { path, error: String(err && err.message ? err.message : err) };
    }
  })
);
return { count: results.length, files: results };`,
		ExampleArgs: map[string]any{
			"paths":     []string{"README.md", "go.mod"},
			"max_bytes": 16384,
		},
	},
	{
		Name:        "parallel-bash",
		Description: "Run multiple shell commands in parallel and collect their outputs",
		Code: `const commands = Array.isArray(args.commands) ? args.commands : [];
if (commands.length === 0) {
  throw new Error("args.commands must be a non-empty array of shell commands");
}
const results = await Promise.all(
  commands.map(async (cmd) => {
    try {
      const params = { cmd, execution_mode: "sync" };
      if (args.workdir) params.workdir = args.workdir;
      if (typeof args.timeout_ms === "number") params.timeout_ms = args.timeout_ms;
      const res = await tools.bash(params);
      return { cmd, result: res };
    } catch (err) {
      return { cmd, error: String(err && err.message ? err.message : err) };
    }
  })
);
return { count: results.length, results };`,
		ExampleArgs: map[string]any{
			"commands": []string{"uname -a", "go version"},
			"workdir":  ".",
		},
	},
	{
		Name:        "repo-scan",
		Description: "List files in a repository directory and optionally search for a text or regex query",
		Code: `const targetPath = args.path || ".";
const maxDepth = typeof args.max_depth === "number" ? args.max_depth : 3;
const tasks = [
  tools.list_dir({ path: targetPath, max_depth: maxDepth }),
];
if (args.query) {
  const searchParams = {
    path: targetPath,
    query: String(args.query),
    max_results: typeof args.max_results === "number" ? args.max_results : 50,
  };
  if (typeof args.regex === "boolean") searchParams.regex = args.regex;
  tasks.push(tools.search_text(searchParams));
}
const [listing, search] = await Promise.all(tasks);
return {
  path: targetPath,
  entry_count: Array.isArray(listing.entries) ? listing.entries.length : 0,
  entries: listing.entries || [],
  search: search || null,
};`,
		ExampleArgs: map[string]any{
			"path":      ".",
			"max_depth": 3,
			"query":     "TODO",
		},
	},
	{
		Name:        "mcp-call",
		Description: "Invoke a qualified dynamic MCP tool (<server>:<tool>) or search available dynamic MCP tools",
		Code: `if (args.name) {
  return await tools.mcp_tool_call({
    name: String(args.name),
    arguments: args.arguments && typeof args.arguments === "object" ? args.arguments : {},
  });
}
if (args.query) {
  const params = {
    query: String(args.query),
    limit: typeof args.limit === "number" ? args.limit : 10,
  };
  if (args.server) params.server = String(args.server);
  return await tools.mcp_tool_search(params);
}
throw new Error("provide args.name (<server>:<tool>) to call or args.query to search");`,
		ExampleArgs: map[string]any{
			"name":      "server:tool",
			"arguments": map[string]any{},
		},
	},
	{
		Name:        "node-health",
		Description: "Gather AgentDock context, host system info, and active shell sessions in parallel",
		Code: `const safe = async (fn) => {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
};
const [contextInfo, hostInfo, sessions] = await Promise.all([
  safe(() => tools.agentdock_context({})),
  safe(() => tools.bash({ cmd: "uname -a && uptime", execution_mode: "sync" })),
  safe(() => tools.session_observe({ action: "list" })),
]);
return {
  context: contextInfo,
  host: hostInfo,
  sessions,
};`,
		ExampleArgs: map[string]any{},
	},
}

// Templates returns a copy of all built-in run_code templates.
func Templates() []TemplateInfo {
	out := make([]TemplateInfo, len(builtinTemplates))
	for i, tpl := range builtinTemplates {
		out[i] = cloneTemplateInfo(tpl)
	}
	return out
}

// GetTemplate looks up a built-in template by name (case-insensitive).
func GetTemplate(name string) (TemplateInfo, bool) {
	needle := strings.ToLower(strings.TrimSpace(name))
	if needle == "" {
		return TemplateInfo{}, false
	}
	for _, tpl := range builtinTemplates {
		if tpl.Name == needle {
			return cloneTemplateInfo(tpl), true
		}
	}
	return TemplateInfo{}, false
}

func cloneTemplateInfo(tpl TemplateInfo) TemplateInfo {
	cp := tpl
	if tpl.ExampleArgs != nil {
		raw, err := json.Marshal(tpl.ExampleArgs)
		if err == nil {
			var cloned map[string]any
			if json.Unmarshal(raw, &cloned) == nil {
				cp.ExampleArgs = cloned
			}
		}
	}
	return cp
}

// ParseKVArg parses a "key=value" argument string.
// When forceString is false, values that are valid JSON (numbers, booleans,
// null, arrays, objects, or quoted strings) are decoded as JSON; otherwise the
// raw value is kept as a string.
func ParseKVArg(raw string, forceString bool) (string, any, error) {
	k, v, ok := strings.Cut(raw, "=")
	if !ok {
		return "", nil, fmt.Errorf("invalid key=value argument %q: missing '='", raw)
	}
	key := strings.TrimSpace(k)
	if key == "" {
		return "", nil, fmt.Errorf("invalid key=value argument %q: empty key", raw)
	}
	if forceString {
		return key, v, nil
	}
	trimmed := strings.TrimSpace(v)
	if trimmed == "" {
		return key, "", nil
	}
	if json.Valid([]byte(trimmed)) {
		var parsed any
		if err := json.Unmarshal([]byte(trimmed), &parsed); err == nil {
			return key, parsed, nil
		}
	}
	return key, v, nil
}

// BuildRequest validates Options, loads code/preludes/args, and returns a normalized Request.
func BuildRequest(opts Options) (*Request, error) {
	hasCode := strings.TrimSpace(opts.Code) != ""
	hasFile := strings.TrimSpace(opts.File) != ""
	hasTemplate := strings.TrimSpace(opts.Template) != ""

	sourceCount := 0
	if hasCode {
		sourceCount++
	}
	if hasFile {
		sourceCount++
	}
	if hasTemplate {
		sourceCount++
	}
	if sourceCount == 0 {
		return nil, errors.New("no code source provided: specify inline code, a file, or a template")
	}
	if sourceCount > 1 {
		return nil, errors.New("multiple code sources specified: choose only one of code, file, or template")
	}

	filePath := strings.TrimSpace(opts.File)
	argsFilePath := strings.TrimSpace(opts.ArgsFile)
	if filePath == "-" && argsFilePath == "-" {
		return nil, errors.New("cannot read both code file and args file from stdin ('-')")
	}

	var mainCode string
	switch {
	case hasCode:
		mainCode = opts.Code
	case hasFile:
		data, err := readInputFile(filePath, opts.Stdin)
		if err != nil {
			return nil, fmt.Errorf("read code file %q: %w", filePath, err)
		}
		mainCode = string(data)
	case hasTemplate:
		tpl, ok := GetTemplate(opts.Template)
		if !ok {
			return nil, fmt.Errorf("unknown template %q", opts.Template)
		}
		mainCode = tpl.Code
	}

	if strings.TrimSpace(mainCode) == "" {
		return nil, errors.New("code body is empty")
	}

	if opts.Expr {
		mainCode = "return (\n" + strings.TrimSpace(mainCode) + "\n);"
	}

	var sections []string
	for _, p := range opts.PreludeFiles {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return nil, fmt.Errorf("read prelude file %q: %w", p, err)
		}
		if trimmed := strings.TrimSpace(string(data)); trimmed != "" {
			sections = append(sections, trimmed)
		}
	}
	sections = append(sections, mainCode)
	finalCode := strings.Join(sections, "\n\n")

	args := map[string]any{}

	if argsFilePath != "" {
		data, err := readInputFile(argsFilePath, opts.Stdin)
		if err != nil {
			return nil, fmt.Errorf("read args file %q: %w", argsFilePath, err)
		}
		fileArgs, err := parseArgsObject(data)
		if err != nil {
			return nil, fmt.Errorf("parse args file %q: %w", argsFilePath, err)
		}
		for k, v := range fileArgs {
			args[k] = v
		}
	}

	if strings.TrimSpace(opts.ArgsJSON) != "" {
		jsonArgs, err := parseArgsObject([]byte(opts.ArgsJSON))
		if err != nil {
			return nil, fmt.Errorf("parse args JSON: %w", err)
		}
		for k, v := range jsonArgs {
			args[k] = v
		}
	}

	for _, raw := range opts.KVArgs {
		k, v, err := ParseKVArg(raw, false)
		if err != nil {
			return nil, err
		}
		args[k] = v
	}

	for _, raw := range opts.StrArgs {
		k, v, err := ParseKVArg(raw, true)
		if err != nil {
			return nil, err
		}
		args[k] = v
	}

	nodeID := strings.TrimSpace(opts.NodeID)
	if nodeID == "" {
		nodeID = strings.TrimSpace(opts.DefaultNode)
	}

	return &Request{
		NodeID: nodeID,
		Code:   finalCode,
		Args:   args,
	}, nil
}

func readInputFile(path string, stdin io.Reader) ([]byte, error) {
	if path == "-" {
		if stdin == nil {
			return nil, errors.New("stdin reader is nil")
		}
		return io.ReadAll(stdin)
	}
	return os.ReadFile(path)
}

func parseArgsObject(data []byte) (map[string]any, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return nil, errors.New("empty JSON input")
	}
	if trimmed[0] != '{' {
		return nil, errors.New("args must be a JSON object")
	}
	var out map[string]any
	if err := json.Unmarshal(trimmed, &out); err != nil {
		return nil, err
	}
	if out == nil {
		out = map[string]any{}
	}
	return out, nil
}

// Execute resolves the target node ID if needed and invokes the MCP run_code tool.
func Execute(ctx context.Context, c *client.Client, req *Request, defaultNode string) (*Result, error) {
	if c == nil {
		return nil, errors.New("client is nil")
	}
	if req == nil {
		return nil, errors.New("request is nil")
	}
	if strings.TrimSpace(req.Code) == "" {
		return nil, errors.New("request code is empty")
	}

	nodeID, err := c.ResolveNodeID(ctx, req.NodeID, defaultNode, "run_code")
	if err != nil {
		return nil, err
	}

	args := req.Args
	if args == nil {
		args = map[string]any{}
	}

	start := time.Now()
	rawRes, err := c.CallTool(ctx, "run_code", map[string]any{
		"node_id": nodeID,
		"code":    req.Code,
		"args":    args,
	}, client.MCPOptions{})
	elapsedMS := time.Since(start).Milliseconds()
	if err != nil {
		return nil, err
	}

	res := &Result{
		NodeID:    nodeID,
		ElapsedMS: elapsedMS,
		RawResult: rawRes,
		Data:      rawRes.UnwrapJSON(),
		IsError:   rawRes.IsError,
	}
	if rawRes.IsError {
		res.Error = rawRes.ErrorText()
	}
	return res, nil
}

type jsonSchema struct {
	Type       any                   `json:"type,omitempty"`
	Enum       []any                 `json:"enum,omitempty"`
	Items      *jsonSchema           `json:"items,omitempty"`
	Properties map[string]jsonSchema `json:"properties,omitempty"`
	Required   []string              `json:"required,omitempty"`
	AnyOf      []jsonSchema          `json:"anyOf,omitempty"`
	OneOf      []jsonSchema          `json:"oneOf,omitempty"`
}

// RenderToolsDTS renders concise TypeScript-like declarations (`declare const tools: { ... }`)
// for MCP tools available inside run_code on the given nodeID.
func RenderToolsDTS(tools []client.MCPToolDefinition, nodeID string) string {
	targetNode := strings.TrimSpace(nodeID)
	filtered := make([]client.MCPToolDefinition, 0, len(tools))
	for _, t := range tools {
		if t.Name == "" || t.Name == "run_code" {
			continue
		}
		if !toolAvailableOnNode(t, targetNode) {
			continue
		}
		filtered = append(filtered, t)
	}
	sort.Slice(filtered, func(i, j int) bool {
		return filtered[i].Name < filtered[j].Name
	})

	var b strings.Builder
	b.WriteString("declare const tools: {\n")
	for _, t := range filtered {
		if desc := firstLine(t.Description); desc != "" {
			b.WriteString("  /** ")
			b.WriteString(strings.ReplaceAll(desc, "*/", "* /"))
			b.WriteString(" */\n")
		}
		b.WriteString("  ")
		b.WriteString(formatTSKey(t.Name))
		b.WriteString("(")
		b.WriteString(renderToolArgSignature(t.InputSchema))
		b.WriteString("): Promise<any>;\n")
	}
	b.WriteString("};\n")
	return b.String()
}

func toolAvailableOnNode(tool client.MCPToolDefinition, nodeID string) bool {
	if nodeID == "" {
		return true
	}
	providers := client.ToolProviderNodes(tool)
	if len(providers) > 0 {
		return slices.Contains(providers, nodeID)
	}
	return !client.ToolRequiresNodeID(tool)
}

func renderToolArgSignature(raw json.RawMessage) string {
	if len(bytes.TrimSpace(raw)) == 0 {
		return "args?: Record<string, any>"
	}
	var schema jsonSchema
	if err := json.Unmarshal(raw, &schema); err != nil {
		return "args?: Record<string, any>"
	}
	if len(schema.Properties) == 0 {
		return "args?: Record<string, any>"
	}

	reqSet := make(map[string]bool, len(schema.Required))
	for _, r := range schema.Required {
		reqSet[r] = true
	}

	keys := make([]string, 0, len(schema.Properties))
	for k := range schema.Properties {
		if k == "node_id" {
			continue
		}
		keys = append(keys, k)
	}
	if len(keys) == 0 {
		return "args?: Record<string, any>"
	}
	sort.Strings(keys)

	hasRequired := false
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		required := reqSet[k]
		if required {
			hasRequired = true
		}
		opt := "?"
		if required {
			opt = ""
		}
		parts = append(parts, fmt.Sprintf("%s%s: %s", formatTSKey(k), opt, renderTSType(schema.Properties[k], 0)))
	}

	argOpt := "?"
	if hasRequired {
		argOpt = ""
	}
	return fmt.Sprintf("args%s: { %s }", argOpt, strings.Join(parts, "; "))
}

func renderTSType(s jsonSchema, depth int) string {
	if depth > 3 {
		return "any"
	}
	if len(s.Enum) > 0 {
		lits := make([]string, 0, len(s.Enum))
		for _, v := range s.Enum {
			b, err := json.Marshal(v)
			if err == nil {
				lits = append(lits, string(b))
			}
		}
		if len(lits) > 0 {
			return strings.Join(lits, " | ")
		}
	}
	if len(s.AnyOf) > 0 {
		return renderUnion(s.AnyOf, depth+1)
	}
	if len(s.OneOf) > 0 {
		return renderUnion(s.OneOf, depth+1)
	}

	switch t := s.Type.(type) {
	case string:
		return renderPrimitiveOrComposite(t, s, depth)
	case []any:
		parts := make([]string, 0, len(t))
		for _, item := range t {
			if name, ok := item.(string); ok {
				parts = append(parts, renderPrimitiveOrComposite(name, s, depth))
			}
		}
		if len(parts) > 0 {
			return strings.Join(parts, " | ")
		}
	}

	if len(s.Properties) > 0 {
		return renderObjectType(s, depth)
	}
	return "any"
}

func renderUnion(schemas []jsonSchema, depth int) string {
	parts := make([]string, 0, len(schemas))
	seen := make(map[string]bool, len(schemas))
	for _, sub := range schemas {
		ts := renderTSType(sub, depth)
		if !seen[ts] {
			seen[ts] = true
			parts = append(parts, ts)
		}
	}
	if len(parts) == 0 {
		return "any"
	}
	return strings.Join(parts, " | ")
}

func renderPrimitiveOrComposite(t string, s jsonSchema, depth int) string {
	switch t {
	case "string":
		return "string"
	case "integer", "number":
		return "number"
	case "boolean":
		return "boolean"
	case "null":
		return "null"
	case "array":
		if s.Items != nil {
			elem := renderTSType(*s.Items, depth+1)
			if strings.Contains(elem, " | ") {
				return "(" + elem + ")[]"
			}
			return elem + "[]"
		}
		return "any[]"
	case "object":
		if len(s.Properties) > 0 {
			return renderObjectType(s, depth)
		}
		return "Record<string, any>"
	default:
		return "any"
	}
}

func renderObjectType(s jsonSchema, depth int) string {
	reqSet := make(map[string]bool, len(s.Required))
	for _, r := range s.Required {
		reqSet[r] = true
	}
	keys := make([]string, 0, len(s.Properties))
	for k := range s.Properties {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		opt := "?"
		if reqSet[k] {
			opt = ""
		}
		parts = append(parts, fmt.Sprintf("%s%s: %s", formatTSKey(k), opt, renderTSType(s.Properties[k], depth+1)))
	}
	return "{ " + strings.Join(parts, "; ") + " }"
}

func formatTSKey(name string) string {
	if isValidJSIdent(name) {
		return name
	}
	b, _ := json.Marshal(name)
	return string(b)
}

func isValidJSIdent(s string) bool {
	if s == "" {
		return false
	}
	for i, r := range s {
		if i == 0 {
			if !unicode.IsLetter(r) && r != '_' && r != '$' {
				return false
			}
		} else {
			if !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '_' && r != '$' {
				return false
			}
		}
	}
	return true
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	if idx := strings.IndexAny(s, "\r\n"); idx >= 0 {
		s = strings.TrimSpace(s[:idx])
	}
	if len(s) > 120 {
		return s[:117] + "..."
	}
	return s
}

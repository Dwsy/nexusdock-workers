package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/uvwt/nexusdock-workers/cli/internal/client"
)

func (a *App) runContext(ctx context.Context, _ []string) error {
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	adCtx, raw, err := c.AgentDockContext(ctx)
	if err != nil {
		return err
	}
	if a.format == FormatJSON || a.format == FormatJSONL || a.format == FormatRaw {
		return writeRawJSON(a.stdout, raw, a.format)
	}
	tw := newTabWriter(a.stdout)
	fmt.Fprintln(tw, "NODE_ID\tNAME\tONLINE\tOS/ARCH\tVERSION\tCAPABILITIES")
	for _, n := range adCtx.Nodes {
		osArch := strings.Trim(n.OS+"/"+n.Arch, "/")
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%d\n",
			n.NodeID, n.Name, boolLabel(n.Online, "online", "offline"), osArch, n.Version, len(n.Capabilities))
	}
	return tw.Flush()
}

func (a *App) runTools(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return a.toolsList(ctx, nil)
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "list", "ls":
		return a.toolsList(ctx, rest)
	case "search":
		return a.toolsSearch(ctx, rest)
	case "inspect", "schema", "show":
		return a.toolsInspect(ctx, rest)
	case "call", "exec", "invoke":
		return a.toolsCall(ctx, rest)
	case "-h", "--help", "help":
		fmt.Fprintln(a.stdout, `Usage: nexusdock-cli tools <subcommand>

Subcommands:
  list [--node ID] [--search Q] [--manual]    List available MCP/node tools
  search <query> [--node ID]                  Search live node tools via node_tool_search
  inspect <tool> [--manual]                   Show full input/output schema for a tool
  call <tool> [flags]                         Invoke a tool on a node or Nexus

Call flags:
  --node <id|name>       Target node (auto-resolved if omitted and 1 node is online)
  --arg key=value        Repeatable argument (auto-parses JSON numbers/bools/objects)
  --str key=value        Repeatable argument forced as string
  --args '{...}'         JSON object of arguments
  --args-file <path>     JSON file of arguments ("-" for stdin)
  --manual               Target /mcp/manual endpoint
  --raw                  Print raw MCP response envelope`)
		return nil
	default:
		return fmt.Errorf("unknown tools subcommand %q", sub)
	}
}

func (a *App) toolsList(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("tools list", flag.ContinueOnError)
	fs.SetOutput(a.stderr)
	nodeFilter := fs.String("node", "", "Filter by node_id")
	search := fs.String("search", "", "Substring filter on name or description")
	manual := fs.Bool("manual", a.manual, "Query /mcp/manual endpoint")
	if err := fs.Parse(args); err != nil {
		return err
	}

	c, cfg, err := a.newClient()
	if err != nil {
		return err
	}
	nFilter := strings.TrimSpace(*nodeFilter)
	if nFilter == "" {
		nFilter = strings.TrimSpace(a.opts.DefaultNode)
	}
	mcpOpts := client.MCPOptions{Manual: *manual, PinnedNodeID: nFilter}
	if !*manual {
		mcpOpts.PinnedNodeID = ""
	}
	tools, err := c.ListTools(ctx, mcpOpts)
	if err != nil {
		return err
	}

	q := strings.ToLower(strings.TrimSpace(*search))
	var filtered []client.MCPToolDefinition
	for _, t := range tools {
		if q != "" && !strings.Contains(strings.ToLower(t.Name), q) && !strings.Contains(strings.ToLower(t.Description), q) {
			continue
		}
		if nFilter != "" && !*manual {
			providers := client.ToolProviderNodes(t)
			if len(providers) > 0 && !sliceContains(providers, nFilter) && nFilter != cfg.DefaultNode {
				continue
			}
		}
		filtered = append(filtered, t)
	}

	if a.format == FormatJSON {
		return writeJSON(a.stdout, map[string]any{"tools": filtered})
	}
	if a.format == FormatJSONL {
		for _, t := range filtered {
			if err := writeJSONLine(a.stdout, t); err != nil {
				return err
			}
		}
		return nil
	}
	tw := newTabWriter(a.stdout)
	fmt.Fprintln(tw, "TOOL\tNODES\tDESCRIPTION")
	for _, t := range filtered {
		nodes := strings.Join(client.ToolProviderNodes(t), ",")
		if nodes == "" {
			nodes = "nexus"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\n", t.Name, nodes, truncate(t.Description, 72))
	}
	return tw.Flush()
}

func (a *App) toolsSearch(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("tools search", flag.ContinueOnError)
	fs.SetOutput(a.stderr)
	nodeID := fs.String("node", "", "Optional target node_id")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("usage: nexusdock-cli tools search [--node ID] <query>")
	}
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	callArgs := map[string]any{"query": strings.Join(fs.Args(), " ")}
	if n := strings.TrimSpace(*nodeID); n != "" {
		callArgs["node_id"] = n
	}
	res, err := c.CallTool(ctx, "node_tool_search", callArgs, client.MCPOptions{})
	if err != nil {
		return err
	}
	return a.printToolResult(res, false)
}

func (a *App) toolsInspect(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("tools inspect", flag.ContinueOnError)
	fs.SetOutput(a.stderr)
	manual := fs.Bool("manual", a.manual, "Query /mcp/manual endpoint")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("usage: nexusdock-cli tools inspect <tool_name>")
	}
	target := fs.Arg(0)
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	tools, err := c.ListTools(ctx, client.MCPOptions{Manual: *manual})
	if err != nil {
		return err
	}
	for _, t := range tools {
		if t.Name == target {
			if a.format == FormatJSONL {
				return writeJSONLine(a.stdout, t)
			}
			return writeJSON(a.stdout, t)
		}
	}
	return fmt.Errorf("tool %q not found", target)
}

func (a *App) toolsCall(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("tools call", flag.ContinueOnError)
	fs.SetOutput(a.stderr)
	nodeFlag := fs.String("node", "", "Target node_id or node name")
	argsJSON := fs.String("args", "", "JSON object of tool arguments")
	argsFile := fs.String("args-file", "", "Path to JSON file of arguments ('-' for stdin)")
	manual := fs.Bool("manual", a.manual, "Use /mcp/manual endpoint")
	raw := fs.Bool("raw", a.format == FormatRaw, "Output raw MCP envelope")
	var kvArgs, strArgs stringSliceFlag
	fs.Var(&kvArgs, "arg", "Repeatable key=value argument (JSON-parsed when valid)")
	fs.Var(&strArgs, "str", "Repeatable key=value argument forced as string")

	pos, err := parseFlags(fs, args)
	if err != nil {
		return err
	}
	if len(pos) < 1 {
		return errors.New("usage: nexusdock-cli tools call <tool_name> [--node ID] [--arg k=v ...] [--args '{...}']")
	}
	toolName := pos[0]
	if len(pos) > 1 && strings.TrimSpace(*argsJSON) == "" {
		// Allow passing inline JSON as second positional arg: `tools call bash '{"cmd":"ls"}'`
		candidate := strings.TrimSpace(pos[1])
		if strings.HasPrefix(candidate, "{") {
			*argsJSON = candidate
		}
	}

	callArgs, err := parseToolArgs(*argsJSON, *argsFile, kvArgs, strArgs, a.stdin)
	if err != nil {
		return err
	}

	c, cfg, err := a.newClient()
	if err != nil {
		return err
	}

	explicitNode := strings.TrimSpace(*nodeFlag)
	if explicitNode == "" {
		explicitNode = strings.TrimSpace(a.opts.DefaultNode)
	}
	if _, hasNode := callArgs["node_id"]; !hasNode {
		if explicitNode != "" {
			resolved, err := c.ResolveNodeID(ctx, explicitNode, cfg.DefaultNode, "")
			if err != nil {
				return err
			}
			callArgs["node_id"] = resolved
		} else if !isNexusCanonicalTool(toolName) {
			// Auto-resolve node_id for node tools when omitted.
			resolved, err := c.ResolveNodeID(ctx, "", cfg.DefaultNode, toolName)
			if err != nil {
				return err
			}
			callArgs["node_id"] = resolved
		}
	}

	res, err := c.CallTool(ctx, toolName, callArgs, client.MCPOptions{Manual: *manual})
	if err != nil {
		return err
	}
	return a.printToolResult(res, *raw)
}

func (a *App) printToolResult(res *client.MCPToolCallResult, rawEnvelope bool) error {
	if res.IsError {
		if a.format == FormatJSON {
			_ = writeJSON(a.stdout, res)
		} else if a.format == FormatJSONL {
			_ = writeJSONLine(a.stdout, map[string]any{"ok": false, "error": res.ErrorText()})
		}
		return errors.New(res.ErrorText())
	}
	if rawEnvelope {
		if a.format == FormatJSONL {
			return writeJSONLine(a.stdout, res)
		}
		return writeJSON(a.stdout, res)
	}
	if a.format == FormatJSON || a.format == FormatJSONL {
		return writeRawJSON(a.stdout, res.UnwrapJSON(), a.format)
	}
	txt := res.UnwrapText()
	if txt != "" {
		if !strings.HasSuffix(txt, "\n") {
			txt += "\n"
		}
		_, err := io.WriteString(a.stdout, txt)
		return err
	}
	return nil
}

func parseToolArgs(argsJSON, argsFile string, kvArgs, strArgs []string, stdin io.Reader) (map[string]any, error) {
	out := map[string]any{}
	if strings.TrimSpace(argsFile) != "" {
		var data []byte
		var err error
		if argsFile == "-" {
			data, err = io.ReadAll(stdin)
		} else {
			data, err = os.ReadFile(argsFile)
		}
		if err != nil {
			return nil, fmt.Errorf("read --args-file: %w", err)
		}
		if len(strings.TrimSpace(string(data))) > 0 {
			if err := json.Unmarshal(data, &out); err != nil {
				return nil, fmt.Errorf("parse --args-file JSON: %w", err)
			}
		}
	}
	if strings.TrimSpace(argsJSON) != "" {
		var parsed map[string]any
		if err := json.Unmarshal([]byte(argsJSON), &parsed); err != nil {
			return nil, fmt.Errorf("parse --args JSON: %w", err)
		}
		for k, v := range parsed {
			out[k] = v
		}
	}
	for _, raw := range kvArgs {
		k, v, err := splitKV(raw, false)
		if err != nil {
			return nil, err
		}
		out[k] = v
	}
	for _, raw := range strArgs {
		k, v, err := splitKV(raw, true)
		if err != nil {
			return nil, err
		}
		out[k] = v
	}
	return out, nil
}

func splitKV(raw string, forceStr bool) (string, any, error) {
	idx := strings.IndexByte(raw, '=')
	if idx <= 0 {
		return "", nil, fmt.Errorf("invalid key=value argument %q", raw)
	}
	k := strings.TrimSpace(raw[:idx])
	vStr := raw[idx+1:]
	if forceStr {
		return k, vStr, nil
	}
	trimmed := strings.TrimSpace(vStr)
	if trimmed != "" && json.Valid([]byte(trimmed)) {
		var v any
		if err := json.Unmarshal([]byte(trimmed), &v); err == nil {
			return k, v, nil
		}
	}
	return k, vStr, nil
}

func isNexusCanonicalTool(name string) bool {
	switch name {
	case "agentdock_context",
		"node_tool_search",
		"node_tool_call",
		"recall_search",
		"recall_read",
		"recall_write",
		"recall_maintain",
		"workflow_template_manage",
		"private_note_manage":
		return true
	default:
		return false
	}
}

func sliceContains(ss []string, target string) bool {
	for _, s := range ss {
		if s == target {
			return true
		}
	}
	return false
}

package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"

	"github.com/uvwt/nexusdock-workers/cli/internal/client"
	"github.com/uvwt/nexusdock-workers/cli/internal/codemode"
)

func (a *App) runCodemode(ctx context.Context, args []string) error {
	if len(args) > 0 {
		switch args[0] {
		case "templates", "tpl":
			return a.codemodeTemplates(args[1:])
		case "schema", "dts", "types":
			return a.codemodeSchema(ctx, args[1:])
		case "exec", "run":
			return a.codemodeExec(ctx, args[1:])
		case "-h", "--help", "help":
			a.printCodemodeHelp()
			return nil
		}
	}
	return a.codemodeExec(ctx, args)
}

func (a *App) printCodemodeHelp() {
	fmt.Fprintln(a.stdout, `Usage:
  nexusdock-cli run [flags] [code]
  nexusdock-cli codemode <exec|templates|schema> [flags]

Run async JavaScript against node tools via MCP run_code (codemode).

Examples:
  nexusdock-cli run 'return await tools.list_dir({path: "."})'
  nexusdock-cli run -e 'await tools.bash({cmd: "uname -a"})'
  nexusdock-cli run -f script.js --arg path=/tmp --arg limit=20
  nexusdock-cli run --template parallel-bash --arg 'commands=["uname -a","go version"]'
  cat script.js | nexusdock-cli run -
  nexusdock-cli codemode schema --node node_xxx

Flags:
  --node <id|name>       Target node (auto-resolved if omitted)
  -c, --code <js>        Inline async JS function body
  -f, --file <path>      Read JS code from file ("-" for stdin)
  -e, --expr             Wrap code as a single return expression
  --prelude <path>       Repeatable JS prelude file prepended before code
  --template <name>      Use a built-in codemode template
  --arg key=value        Repeatable arg (JSON-parsed if valid, else string)
  --str key=value        Repeatable arg forced as string
  --args '{...}'         JSON object exposed as args
  --args-file <path>     JSON file for args
  --dry-run              Print assembled run_code request without executing
  --raw                  Print raw MCP response envelope`)
}

func (a *App) codemodeTemplates(args []string) error {
	if len(args) == 1 && args[0] != "" && !strings.HasPrefix(args[0], "-") {
		tpl, ok := codemode.GetTemplate(args[0])
		if !ok {
			return fmt.Errorf("unknown template %q", args[0])
		}
		if a.format == FormatJSON {
			return writeJSON(a.stdout, tpl)
		}
		if a.format == FormatJSONL {
			return writeJSONLine(a.stdout, tpl)
		}
		fmt.Fprintf(a.stdout, "# %s — %s\n\n%s\n", tpl.Name, tpl.Description, tpl.Code)
		return nil
	}
	tpls := codemode.Templates()
	if a.format == FormatJSON {
		return writeJSON(a.stdout, map[string]any{"templates": tpls})
	}
	if a.format == FormatJSONL {
		for _, t := range tpls {
			if err := writeJSONLine(a.stdout, t); err != nil {
				return err
			}
		}
		return nil
	}
	tw := newTabWriter(a.stdout)
	fmt.Fprintln(tw, "TEMPLATE\tDESCRIPTION")
	for _, t := range tpls {
		fmt.Fprintf(tw, "%s\t%s\n", t.Name, t.Description)
	}
	return tw.Flush()
}

func (a *App) codemodeSchema(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("codemode schema", flag.ContinueOnError)
	fs.SetOutput(a.stderr)
	nodeFlag := fs.String("node", "", "Target node_id or name")
	if err := fs.Parse(args); err != nil {
		return err
	}
	c, cfg, err := a.newClient()
	if err != nil {
		return err
	}
	nodeID := strings.TrimSpace(*nodeFlag)
	if nodeID == "" {
		nodeID = strings.TrimSpace(a.opts.DefaultNode)
	}
	if nodeID == "" {
		nodeID = cfg.DefaultNode
	}
	if nodeID != "" && !strings.HasPrefix(nodeID, "node_") {
		if resolved, rerr := c.ResolveNodeID(ctx, nodeID, cfg.DefaultNode, ""); rerr == nil {
			nodeID = resolved
		}
	}
	tools, err := c.ListTools(ctx, client.MCPOptions{})
	if err != nil {
		return err
	}
	dts := codemode.RenderToolsDTS(tools, nodeID)
	if a.format == FormatJSON {
		return writeJSON(a.stdout, map[string]any{"node_id": nodeID, "dts": dts})
	}
	if a.format == FormatJSONL {
		return writeJSONLine(a.stdout, map[string]any{"node_id": nodeID, "dts": dts})
	}
	_, err = io.WriteString(a.stdout, dts)
	return err
}

func (a *App) codemodeExec(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	fs.SetOutput(a.stderr)
	nodeFlag := fs.String("node", "", "Target node_id or node name")
	codeFlag := fs.String("code", "", "Inline JS code")
	codeShort := fs.String("c", "", "Inline JS code (shorthand)")
	fileFlag := fs.String("file", "", "JS file path ('-' for stdin)")
	fileShort := fs.String("f", "", "JS file path (shorthand)")
	exprFlag := fs.Bool("expr", false, "Wrap code as return expression")
	exprShort := fs.Bool("e", false, "Wrap code as return expression (shorthand)")
	templateFlag := fs.String("template", "", "Built-in codemode template name")
	argsJSON := fs.String("args", "", "JSON object exposed as args")
	argsFile := fs.String("args-file", "", "JSON file exposed as args")
	dryRun := fs.Bool("dry-run", false, "Print assembled run_code request without executing")
	rawFlag := fs.Bool("raw", a.format == FormatRaw, "Print raw MCP tool response envelope")
	var kvArgs, strArgs, preludes stringSliceFlag
	fs.Var(&kvArgs, "arg", "Repeatable key=value arg")
	fs.Var(&strArgs, "str", "Repeatable key=value string arg")
	fs.Var(&preludes, "prelude", "Repeatable JS prelude file path")

	pos, err := parseFlags(fs, args)
	if err != nil {
		return err
	}

	code := *codeFlag
	if code == "" {
		code = *codeShort
	}
	file := *fileFlag
	if file == "" {
		file = *fileShort
	}
	if code == "" && file == "" && *templateFlag == "" && len(pos) > 0 {
		first := pos[0]
		if first == "-" {
			file = "-"
		} else {
			code = strings.Join(pos, " ")
		}
	}

	explicitNode := strings.TrimSpace(*nodeFlag)
	if explicitNode == "" {
		explicitNode = strings.TrimSpace(a.opts.DefaultNode)
	}

	req, err := codemode.BuildRequest(codemode.Options{
		NodeID:       explicitNode,
		Code:         code,
		File:         file,
		Expr:         *exprFlag || *exprShort,
		PreludeFiles: preludes,
		Template:     *templateFlag,
		ArgsJSON:     *argsJSON,
		ArgsFile:     *argsFile,
		KVArgs:       kvArgs,
		StrArgs:      strArgs,
		Stdin:        a.stdin,
		DryRun:       *dryRun,
	})
	if err != nil {
		return err
	}

	if *dryRun {
		if a.format == FormatJSONL {
			return writeJSONLine(a.stdout, req)
		}
		return writeJSON(a.stdout, req)
	}

	c, cfg, err := a.newClient()
	if err != nil {
		return err
	}

	res, err := codemode.Execute(ctx, c, req, cfg.DefaultNode)
	if err != nil {
		return err
	}
	if res.IsError {
		if a.format == FormatJSON {
			_ = writeJSON(a.stdout, res)
		} else if a.format == FormatJSONL {
			_ = writeJSONLine(a.stdout, res)
		}
		return errors.New(res.Error)
	}

	if *rawFlag {
		if a.format == FormatJSONL {
			return writeJSONLine(a.stdout, res.RawResult)
		}
		return writeJSON(a.stdout, res.RawResult)
	}
	if a.format == FormatJSON || a.format == FormatJSONL {
		return writeRawJSON(a.stdout, res.Data, a.format)
	}
	return writeRawJSON(a.stdout, res.Data, FormatJSON)
}

// runMCP provides ergonomic wrappers around dynamic MCP node tools (mcp_tool_search/inspect/call).
func (a *App) runMCP(ctx context.Context, args []string) error {
	if len(args) == 0 {
		fmt.Fprintln(a.stdout, `Usage: nexusdock-cli mcp <subcommand>

Subcommands:
  search <query> [--server NAME] [--limit N] [--node ID]
  inspect <server:tool> [--node ID]
  call <server:tool> [--args '{...}'] [--arg k=v ...] [--node ID]
  raw <jsonrpc_method> [--params '{...}'] [--manual] [--node ID]`)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "search":
		fs := flag.NewFlagSet("mcp search", flag.ContinueOnError)
		fs.SetOutput(a.stderr)
		nodeID := fs.String("node", "", "Target node_id or name")
		server := fs.String("server", "", "Dynamic MCP server name")
		limit := fs.Int("limit", 10, "Max results")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if fs.NArg() < 1 {
			return errors.New("usage: nexusdock-cli mcp search <query> [--server NAME] [--limit N] [--node ID]")
		}
		c, cfg, err := a.newClient()
		if err != nil {
			return err
		}
		nid, err := c.ResolveNodeID(ctx, firstNonEmpty(*nodeID, a.opts.DefaultNode), cfg.DefaultNode, "mcp_tool_search")
		if err != nil {
			return err
		}
		callArgs := map[string]any{
			"node_id": nid,
			"query":   strings.Join(fs.Args(), " "),
			"limit":   *limit,
		}
		if strings.TrimSpace(*server) != "" {
			callArgs["server"] = strings.TrimSpace(*server)
		}
		res, err := c.CallTool(ctx, "mcp_tool_search", callArgs, client.MCPOptions{})
		if err != nil {
			return err
		}
		return a.printToolResult(res, false)

	case "inspect":
		fs := flag.NewFlagSet("mcp inspect", flag.ContinueOnError)
		fs.SetOutput(a.stderr)
		nodeID := fs.String("node", "", "Target node_id or name")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if fs.NArg() != 1 {
			return errors.New("usage: nexusdock-cli mcp inspect <server:tool> [--node ID]")
		}
		c, cfg, err := a.newClient()
		if err != nil {
			return err
		}
		nid, err := c.ResolveNodeID(ctx, firstNonEmpty(*nodeID, a.opts.DefaultNode), cfg.DefaultNode, "mcp_tool_inspect")
		if err != nil {
			return err
		}
		res, err := c.CallTool(ctx, "mcp_tool_inspect", map[string]any{
			"node_id": nid,
			"name":    fs.Arg(0),
		}, client.MCPOptions{})
		if err != nil {
			return err
		}
		return a.printToolResult(res, false)

	case "call":
		fs := flag.NewFlagSet("mcp call", flag.ContinueOnError)
		fs.SetOutput(a.stderr)
		nodeID := fs.String("node", "", "Target node_id or name")
		argsJSON := fs.String("args", "", "JSON object of arguments")
		argsFile := fs.String("args-file", "", "JSON file of arguments")
		var kvArgs, strArgs stringSliceFlag
		fs.Var(&kvArgs, "arg", "Repeatable key=value arg")
		fs.Var(&strArgs, "str", "Repeatable key=value string arg")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if fs.NArg() != 1 {
			return errors.New("usage: nexusdock-cli mcp call <server:tool> [--args '{...}'] [--arg k=v ...] [--node ID]")
		}
		toolArgs, err := parseToolArgs(*argsJSON, *argsFile, kvArgs, strArgs, a.stdin)
		if err != nil {
			return err
		}
		c, cfg, err := a.newClient()
		if err != nil {
			return err
		}
		nid, err := c.ResolveNodeID(ctx, firstNonEmpty(*nodeID, a.opts.DefaultNode), cfg.DefaultNode, "mcp_tool_call")
		if err != nil {
			return err
		}
		res, err := c.CallTool(ctx, "mcp_tool_call", map[string]any{
			"node_id":   nid,
			"name":      fs.Arg(0),
			"arguments": toolArgs,
		}, client.MCPOptions{})
		if err != nil {
			return err
		}
		return a.printToolResult(res, false)

	case "raw":
		fs := flag.NewFlagSet("mcp raw", flag.ContinueOnError)
		fs.SetOutput(a.stderr)
		paramsJSON := fs.String("params", "{}", "JSON-RPC params object")
		manual := fs.Bool("manual", a.manual, "Target /mcp/manual")
		nodeID := fs.String("node", "", "Pinned node_id when --manual is set")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if fs.NArg() != 1 {
			return errors.New("usage: nexusdock-cli mcp raw <method> [--params '{...}'] [--manual]")
		}
		params, err := parseToolArgs(*paramsJSON, "", nil, nil, a.stdin)
		if err != nil {
			return err
		}
		c, _, err := a.newClient()
		if err != nil {
			return err
		}
		resp, err := c.MCPRaw(ctx, fs.Arg(0), params, client.MCPOptions{
			Manual:       *manual,
			PinnedNodeID: strings.TrimSpace(*nodeID),
		})
		if err != nil {
			return err
		}
		return writeRawJSON(a.stdout, resp.Result, a.format)

	default:
		return fmt.Errorf("unknown mcp subcommand %q", sub)
	}
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

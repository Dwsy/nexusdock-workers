package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/uvwt/nexusdock-workers/cli/internal/client"
	"github.com/uvwt/nexusdock-workers/cli/internal/config"
)

const Version = "0.1.0"

// App is the top-level nexusdock-cli application.
type App struct {
	stdin  io.Reader
	stdout io.Writer
	stderr io.Writer

	opts   config.Overrides
	format OutputFormat
	manual bool
}

// New constructs an App with explicit stdio streams (ideal for testing).
func New(stdin io.Reader, stdout, stderr io.Writer) *App {
	return &App{
		stdin:  stdin,
		stdout: stdout,
		stderr: stderr,
		format: FormatHuman,
	}
}

// Run parses global flags, dispatches the subcommand, and returns an OS exit code.
func (a *App) Run(ctx context.Context, args []string) int {
	fs := flag.NewFlagSet("nexusdock-cli", flag.ContinueOnError)
	fs.SetOutput(a.stderr)
	configPath := fs.String("config", "", "Config file path (default ~/.config/nexusdock-cli/config.json)")
	profile := fs.String("profile", "", "Config profile name (or NEXUS_PROFILE)")
	baseURL := fs.String("url", "", "NexusDock Workers base URL (or NEXUS_URL)")
	token := fs.String("token", "", "MCP Bearer token (or NEXUS_TOKEN)")
	session := fs.String("session", "", "Admin session cookie (or NEXUS_SESSION)")
	nodeID := fs.String("node", "", "Default node_id or node name (or NEXUS_NODE)")
	timeoutStr := fs.String("timeout", "", "HTTP timeout duration, e.g. 30s")
	jsonOut := fs.Bool("json", false, "Pretty JSON output")
	jsonlOut := fs.Bool("jsonl", false, "Single-line JSONL output")
	rawOut := fs.Bool("raw", false, "Raw MCP envelope output")
	manual := fs.Bool("manual", false, "Target /mcp/manual endpoint for MCP commands")
	showVersion := fs.Bool("version", false, "Print version and exit")

	fs.Usage = a.printRootHelp

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}

	if *showVersion {
		fmt.Fprintf(a.stdout, "nexusdock-cli %s\n", Version)
		return 0
	}

	var timeout time.Duration
	if strings.TrimSpace(*timeoutStr) != "" {
		d, err := time.ParseDuration(strings.TrimSpace(*timeoutStr))
		if err != nil {
			fmt.Fprintf(a.stderr, "error: invalid --timeout %q: %v\n", *timeoutStr, err)
			return 2
		}
		timeout = d
	}

	a.opts = config.Overrides{
		ConfigPath:  *configPath,
		ProfileName: *profile,
		URL:         *baseURL,
		Token:       *token,
		Session:     *session,
		DefaultNode: *nodeID,
		Timeout:     timeout,
	}
	a.manual = *manual
	switch {
	case *jsonlOut:
		a.format = FormatJSONL
	case *jsonOut:
		a.format = FormatJSON
	case *rawOut:
		a.format = FormatRaw
	default:
		a.format = FormatHuman
	}

	rest := fs.Args()
	if len(rest) == 0 {
		a.printRootHelp()
		return 0
	}

	cmd := rest[0]
	subArgs := rest[1:]

	var err error
	switch cmd {
	case "help", "-h", "--help":
		a.printRootHelp()
		return 0
	case "version":
		fmt.Fprintf(a.stdout, "nexusdock-cli %s\n", Version)
		return 0
	case "config":
		err = a.runConfig(ctx, subArgs)
	case "health":
		err = a.runHealth(ctx, subArgs)
	case "ready":
		err = a.runReady(ctx, subArgs)
	case "status":
		err = a.runStatus(ctx, subArgs)
	case "ops":
		err = a.runOps(ctx, subArgs)
	case "usage":
		err = a.runUsage(ctx, subArgs)
	case "login":
		err = a.runLogin(ctx, subArgs)
	case "logout":
		err = a.runLogout(ctx, subArgs)
	case "whoami", "session":
		err = a.runWhoami(ctx, subArgs)
	case "token":
		err = a.runToken(ctx, subArgs)
	case "nodes", "node":
		err = a.runNodes(ctx, subArgs)
	case "policy":
		err = a.runPolicy(ctx, subArgs)
	case "context", "ctx":
		err = a.runContext(ctx, subArgs)
	case "tools", "tool":
		err = a.runTools(ctx, subArgs)
	case "call":
		err = a.toolsCall(ctx, subArgs)
	case "mcp":
		err = a.runMCP(ctx, subArgs)
	case "run", "run-code", "run_code", "codemode", "cm":
		err = a.runCodemode(ctx, subArgs)
	case "jsonl", "repl":
		err = a.runJSONL(ctx, subArgs)
	default:
		err = fmt.Errorf("unknown command %q (run `nexusdock-cli help` for usage)", cmd)
	}

	if err != nil {
		if a.format == FormatJSONL {
			_ = writeJSONLine(a.stderr, map[string]any{"ok": false, "error": err.Error()})
		} else {
			fmt.Fprintf(a.stderr, "error: %v\n", err)
		}
		return 1
	}
	return 0
}

func (a *App) resolveConfig() (*config.Resolved, error) {
	return config.Resolve(a.opts)
}

func (a *App) newClient() (*client.Client, *config.Resolved, error) {
	cfg, err := a.resolveConfig()
	if err != nil {
		return nil, nil, err
	}
	c, err := client.New(client.Options{
		BaseURL:   cfg.URL,
		Token:     cfg.Token,
		Session:   cfg.Session,
		CSRFToken: cfg.CSRFToken,
		Timeout:   cfg.Timeout,
	})
	if err != nil {
		return nil, nil, err
	}
	return c, cfg, nil
}

func (a *App) printRootHelp() {
	fmt.Fprintln(a.stdout, `nexusdock-cli — Companion Go CLI for NexusDock Workers

Usage:
  nexusdock-cli [global flags] <command> [command flags]

Global Flags:
  --url <url>          NexusDock Workers base URL (env: NEXUS_URL)
  --token <token>      MCP Bearer token (env: NEXUS_TOKEN)
  --session <cookie>   Admin session cookie (env: NEXUS_SESSION)
  --node <id|name>     Default target node (env: NEXUS_NODE)
  --profile <name>     Named config profile (env: NEXUS_PROFILE)
  --config <path>      Config file path (env: NEXUS_CONFIG)
  --timeout <dur>      HTTP timeout, e.g. 30s (env: NEXUS_TIMEOUT)
  --json               Pretty JSON output
  --jsonl              Single-line JSONL output
  --raw                Raw MCP response envelope
  --manual             Target /mcp/manual endpoint

Management Commands:
  config               Manage profiles & connection settings (set/show/use/delete/path)
  login / logout       Authenticate as admin (auto-saves session & MCP token)
  whoami               Show current admin session
  token [show|reset]   View or rotate the MCP Bearer token
  health / ready       Liveness and readiness checks
  status / ops / usage System status, ops diagnostics, and usage metrics
  nodes                Manage nodes (list/get/pair-code/enable/disable/rename/delete/overview/diagnostics/runtime)
  policy               Manage cloud MCP tool policy (list/enable/disable/toggle/save/activate)

Tool & Codemode Commands:
  context              Fetch agentdock_context (connected nodes, capabilities, shared Recall)
  tools                Discover, inspect, and invoke node/Nexus tools (list/search/inspect/call)
  call <tool> ...      Shorthand for 'tools call <tool> ...'
  mcp                  Dynamic MCP wrappers (search/inspect/call/raw)
  run / codemode       Ergonomic run_code execution (inline, -f, -, -e, --prelude, --template, schema, --dry-run)
  jsonl                Interactive/batch JSONL command processor (stdin -> stdout)`)
}

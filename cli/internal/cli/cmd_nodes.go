package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"strings"
)

func (a *App) runNodes(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return a.nodesList(ctx)
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "list", "ls":
		return a.nodesList(ctx)
	case "get", "show", "inspect":
		return a.nodesGet(ctx, rest)
	case "pair-code", "pair":
		return a.nodesPairCode(ctx)
	case "enable":
		return a.nodesSetEnabled(ctx, rest, true)
	case "disable":
		return a.nodesSetEnabled(ctx, rest, false)
	case "rename":
		return a.nodesRename(ctx, rest)
	case "delete", "rm":
		return a.nodesDelete(ctx, rest)
	case "overview":
		return a.nodesOverview(ctx, rest)
	case "diagnostics", "diag":
		return a.nodesDiagnostics(ctx, rest)
	case "runtime":
		return a.nodesRuntime(ctx, rest)
	case "-h", "--help", "help":
		fmt.Fprintln(a.stdout, `Usage: nexusdock-cli nodes <subcommand>

Subcommands:
  list                          List all registered nodes
  get <node_id>                 Show details of a node
  pair-code                     Generate a one-time pairing code
  enable <node_id>              Enable a node
  disable <node_id>             Disable a node
  rename <node_id> <new_name>   Rename a node
  delete <node_id>              Delete a node
  overview <node_id>            Fetch node runtime overview
  diagnostics <node_id>         Fetch node diagnostics
  runtime <node_id> <path>      Proxy GET/POST/DELETE to /v1/runtime/nodes/<id>/<path>`)
		return nil
	default:
		return fmt.Errorf("unknown nodes subcommand %q", sub)
	}
}

func (a *App) nodesList(ctx context.Context) error {
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	// If admin session is present, use /v1/runtime/nodes; otherwise fall back to agentdock_context via MCP token!
	if c.HasSession() {
		nodes, err := c.ListNodes(ctx)
		if err != nil {
			return err
		}
		if a.format == FormatJSON {
			return writeJSON(a.stdout, map[string]any{"nodes": nodes})
		}
		if a.format == FormatJSONL {
			for _, n := range nodes {
				if err := writeJSONLine(a.stdout, n); err != nil {
					return err
				}
			}
			return nil
		}
		tw := newTabWriter(a.stdout)
		fmt.Fprintln(tw, "NODE_ID\tNAME\tONLINE\tENABLED\tOS/ARCH\tVERSION\tTOOLS")
		for _, n := range nodes {
			osArch := strings.Trim(n.OS+"/"+n.Arch, "/")
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\t%d\n",
				n.EffectiveID(),
				n.Name,
				boolLabel(n.Online, "online", "offline"),
				boolLabel(n.Enabled, "enabled", "disabled"),
				osArch,
				n.Version,
				len(n.Capabilities),
			)
		}
		return tw.Flush()
	}

	adCtx, _, err := c.AgentDockContext(ctx)
	if err != nil {
		return err
	}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, map[string]any{"nodes": adCtx.Nodes})
	}
	if a.format == FormatJSONL {
		for _, n := range adCtx.Nodes {
			if err := writeJSONLine(a.stdout, n); err != nil {
				return err
			}
		}
		return nil
	}
	tw := newTabWriter(a.stdout)
	fmt.Fprintln(tw, "NODE_ID\tNAME\tONLINE\tOS/ARCH\tVERSION\tTOOLS")
	for _, n := range adCtx.Nodes {
		osArch := strings.Trim(n.OS+"/"+n.Arch, "/")
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%d\n",
			n.NodeID, n.Name, boolLabel(n.Online, "online", "offline"), osArch, n.Version, len(n.Capabilities))
	}
	return tw.Flush()
}

func (a *App) nodesGet(ctx context.Context, args []string) error {
	if len(args) != 1 {
		return errors.New("usage: nexusdock-cli nodes get <node_id>")
	}
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	node, err := c.GetNode(ctx, args[0])
	if err != nil {
		return err
	}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, node)
	}
	if a.format == FormatJSONL {
		return writeJSONLine(a.stdout, node)
	}
	return writeJSON(a.stdout, node)
}

func (a *App) nodesPairCode(ctx context.Context) error {
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	p, err := c.CreatePairingCode(ctx)
	if err != nil {
		return err
	}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, p)
	}
	if a.format == FormatJSONL {
		return writeJSONLine(a.stdout, p)
	}
	fmt.Fprintf(a.stdout, "code=%s expires_at=%s\n", p.Code, p.ExpiresAt)
	return nil
}

func (a *App) nodesSetEnabled(ctx context.Context, args []string, enabled bool) error {
	if len(args) != 1 {
		verb := "enable"
		if !enabled {
			verb = "disable"
		}
		return fmt.Errorf("usage: nexusdock-cli nodes %s <node_id>", verb)
	}
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	node, err := c.UpdateNode(ctx, args[0], nil, &enabled)
	if err != nil {
		return err
	}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, node)
	}
	if a.format == FormatJSONL {
		return writeJSONLine(a.stdout, node)
	}
	fmt.Fprintf(a.stdout, "Node %s (%s) enabled=%v\n", node.EffectiveID(), node.Name, node.Enabled)
	return nil
}

func (a *App) nodesRename(ctx context.Context, args []string) error {
	if len(args) < 2 {
		return errors.New("usage: nexusdock-cli nodes rename <node_id> <new_name>")
	}
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	newName := strings.Join(args[1:], " ")
	node, err := c.UpdateNode(ctx, args[0], &newName, nil)
	if err != nil {
		return err
	}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, node)
	}
	if a.format == FormatJSONL {
		return writeJSONLine(a.stdout, node)
	}
	fmt.Fprintf(a.stdout, "Renamed node %s to %q\n", node.EffectiveID(), node.Name)
	return nil
}

func (a *App) nodesDelete(ctx context.Context, args []string) error {
	if len(args) != 1 {
		return errors.New("usage: nexusdock-cli nodes delete <node_id>")
	}
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	if err := c.DeleteNode(ctx, args[0]); err != nil {
		return err
	}
	if a.format == FormatJSON || a.format == FormatJSONL {
		return writeJSONLine(a.stdout, map[string]any{"ok": true, "deleted": args[0]})
	}
	fmt.Fprintf(a.stdout, "Deleted node %s\n", args[0])
	return nil
}

func (a *App) nodesOverview(ctx context.Context, args []string) error {
	if len(args) != 1 {
		return errors.New("usage: nexusdock-cli nodes overview <node_id>")
	}
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	raw, err := c.NodeOverview(ctx, args[0])
	if err != nil {
		return err
	}
	return writeRawJSON(a.stdout, raw, a.format)
}

func (a *App) nodesDiagnostics(ctx context.Context, args []string) error {
	if len(args) != 1 {
		return errors.New("usage: nexusdock-cli nodes diagnostics <node_id>")
	}
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	raw, err := c.NodeDiagnostics(ctx, args[0])
	if err != nil {
		return err
	}
	return writeRawJSON(a.stdout, raw, a.format)
}

func (a *App) nodesRuntime(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("nodes runtime", flag.ContinueOnError)
	fs.SetOutput(a.stderr)
	method := fs.String("method", "GET", "HTTP method (GET, POST, DELETE)")
	bodyStr := fs.String("body", "", "JSON body for POST")
	if err := fs.Parse(args); err != nil {
		return err
	}
	pos := fs.Args()
	if len(pos) != 2 {
		return errors.New("usage: nexusdock-cli nodes runtime [--method GET|POST|DELETE] [--body '{...}'] <node_id> <subpath>")
	}
	var body any
	if strings.TrimSpace(*bodyStr) != "" {
		if err := json.Unmarshal([]byte(*bodyStr), &body); err != nil {
			return fmt.Errorf("invalid --body JSON: %w", err)
		}
	}
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	raw, err := c.NodeRuntime(ctx, pos[0], *method, pos[1], body)
	if err != nil {
		return err
	}
	return writeRawJSON(a.stdout, raw, a.format)
}

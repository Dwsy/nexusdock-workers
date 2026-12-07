package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"strings"
)

func (a *App) runPolicy(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return a.policyList(ctx)
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "list", "ls", "show":
		return a.policyList(ctx)
	case "toggle", "enable", "disable":
		return a.policyToggle(ctx, sub, rest)
	case "save":
		return a.policySave(ctx, rest)
	case "activate", "use":
		return a.policyActivate(ctx, rest)
	case "-h", "--help", "help":
		fmt.Fprintln(a.stdout, `Usage: nexusdock-cli policy <subcommand>

Subcommands:
  list                                 Show active tool profile and all tools
  enable <tool>                        Enable a tool in the current policy
  disable <tool>                       Disable a tool in the current policy
  toggle <tool> <true|false>           Toggle a tool explicitly
  save [--replace] <profile_name>      Save current tool selection as a profile
  activate <profile_name>              Activate a saved profile`)
		return nil
	default:
		return fmt.Errorf("unknown policy subcommand %q", sub)
	}
}

func (a *App) policyList(ctx context.Context) error {
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	view, err := c.GetToolPolicy(ctx)
	if err != nil {
		return err
	}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, view)
	}
	if a.format == FormatJSONL {
		for _, t := range view.Tools {
			if err := writeJSONLine(a.stdout, t); err != nil {
				return err
			}
		}
		return nil
	}
	fmt.Fprintf(a.stdout, "Active Profile: %s (profiles: %s)\n\n", view.ActiveProfile, strings.Join(view.Profiles, ", "))
	tw := newTabWriter(a.stdout)
	fmt.Fprintln(tw, "TOOL\tSOURCE\tAVAILABLE\tENABLED\tNODES")
	for _, t := range view.Tools {
		fmt.Fprintf(tw, "%s\t%s\t%v\t%v\t%s\n",
			t.Name, t.Source, t.Available, t.Enabled, strings.Join(t.Nodes, ","))
	}
	return tw.Flush()
}

func (a *App) policyToggle(ctx context.Context, verb string, args []string) error {
	var toolName string
	var enabled bool
	switch verb {
	case "enable":
		if len(args) != 1 {
			return errors.New("usage: nexusdock-cli policy enable <tool>")
		}
		toolName = args[0]
		enabled = true
	case "disable":
		if len(args) != 1 {
			return errors.New("usage: nexusdock-cli policy disable <tool>")
		}
		toolName = args[0]
		enabled = false
	default:
		if len(args) != 2 {
			return errors.New("usage: nexusdock-cli policy toggle <tool> <true|false>")
		}
		toolName = args[0]
		switch strings.ToLower(args[1]) {
		case "true", "1", "on", "yes":
			enabled = true
		case "false", "0", "off", "no":
			enabled = false
		default:
			return fmt.Errorf("invalid boolean %q", args[1])
		}
	}
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	view, err := c.ToggleToolPolicy(ctx, toolName, enabled)
	if err != nil {
		return err
	}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, view)
	}
	if a.format == FormatJSONL {
		return writeJSONLine(a.stdout, view)
	}
	fmt.Fprintf(a.stdout, "Tool %q enabled=%v (active profile: %s)\n", toolName, enabled, view.ActiveProfile)
	return nil
}

func (a *App) policySave(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("policy save", flag.ContinueOnError)
	fs.SetOutput(a.stderr)
	replace := fs.Bool("replace", false, "Overwrite existing profile")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("usage: nexusdock-cli policy save [--replace] <profile_name>")
	}
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	view, err := c.SaveToolProfile(ctx, fs.Arg(0), *replace)
	if err != nil {
		return err
	}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, view)
	}
	if a.format == FormatJSONL {
		return writeJSONLine(a.stdout, view)
	}
	fmt.Fprintf(a.stdout, "Saved tool profile %q\n", fs.Arg(0))
	return nil
}

func (a *App) policyActivate(ctx context.Context, args []string) error {
	if len(args) != 1 {
		return errors.New("usage: nexusdock-cli policy activate <profile_name>")
	}
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	view, err := c.ActivateToolProfile(ctx, args[0])
	if err != nil {
		return err
	}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, view)
	}
	if a.format == FormatJSONL {
		return writeJSONLine(a.stdout, view)
	}
	fmt.Fprintf(a.stdout, "Activated tool profile %q\n", view.ActiveProfile)
	return nil
}

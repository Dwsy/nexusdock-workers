package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"sort"
	"strings"

	"github.com/uvwt/nexusdock-workers/cli/internal/config"
)

func (a *App) runConfig(_ context.Context, args []string) error {
	if len(args) == 0 {
		return a.configShow(nil)
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "show", "get":
		return a.configShow(rest)
	case "path":
		path := a.opts.ConfigPath
		if path == "" {
			var err error
			path, err = config.DefaultPath()
			if err != nil {
				return err
			}
		}
		if a.format == FormatJSON || a.format == FormatJSONL {
			return writeJSONLine(a.stdout, map[string]string{"path": path})
		}
		_, err := fmt.Fprintln(a.stdout, path)
		return err
	case "set", "init":
		return a.configSet(rest)
	case "use":
		return a.configUse(rest)
	case "delete", "rm":
		return a.configDelete(rest)
	case "-h", "--help", "help":
		fmt.Fprintln(a.stdout, `Usage: nexusdock-cli config <subcommand>

Subcommands:
  show              Show effective configuration and profiles (tokens redacted)
  set [flags]       Set url/token/session/node/timeout on active or --profile
  use <profile>     Switch active profile
  delete <profile>  Remove a named profile
  path              Print config file path`)
		return nil
	default:
		return fmt.Errorf("unknown config subcommand %q", sub)
	}
}

func (a *App) configShow(args []string) error {
	fs := flag.NewFlagSet("config show", flag.ContinueOnError)
	fs.SetOutput(a.stderr)
	reveal := fs.Bool("reveal", false, "show unredacted token/session")
	if err := fs.Parse(args); err != nil {
		return err
	}
	res, err := a.resolveConfig()
	if err != nil {
		return err
	}
	fileCfg, err := config.Load(res.ConfigPath)
	if err != nil {
		return err
	}
	names := make([]string, 0, len(fileCfg.Profiles))
	for k := range fileCfg.Profiles {
		names = append(names, k)
	}
	sort.Strings(names)

	tok := res.Token
	sess := res.Session
	if !*reveal {
		tok = config.RedactToken(tok)
		sess = config.RedactToken(sess)
	}

	view := map[string]any{
		"config_path":  res.ConfigPath,
		"profile":      res.ProfileName,
		"profiles":     names,
		"url":          res.URL,
		"token":        tok,
		"session":      sess,
		"default_node": res.DefaultNode,
		"timeout":      res.Timeout.String(),
	}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, view)
	}
	if a.format == FormatJSONL {
		return writeJSONLine(a.stdout, view)
	}
	tw := newTabWriter(a.stdout)
	fmt.Fprintf(tw, "Config Path:\t%s\n", res.ConfigPath)
	fmt.Fprintf(tw, "Profile:\t%s\n", res.ProfileName)
	fmt.Fprintf(tw, "URL:\t%s\n", res.URL)
	fmt.Fprintf(tw, "MCP Token:\t%s\n", tok)
	fmt.Fprintf(tw, "Admin Session:\t%s\n", sess)
	fmt.Fprintf(tw, "Default Node:\t%s\n", res.DefaultNode)
	fmt.Fprintf(tw, "Timeout:\t%s\n", res.Timeout)
	if len(names) > 0 {
		fmt.Fprintf(tw, "Profiles:\t%s\n", strings.Join(names, ", "))
	}
	return tw.Flush()
}

func (a *App) configSet(args []string) error {
	fs := flag.NewFlagSet("config set", flag.ContinueOnError)
	fs.SetOutput(a.stderr)
	urlVal := fs.String("url", "", "NexusDock Workers base URL")
	tokenVal := fs.String("token", "", "MCP Bearer token")
	sessionVal := fs.String("session", "", "Admin session cookie value")
	nodeVal := fs.String("node", "", "Default node_id or node name")
	timeoutSec := fs.Int("timeout-seconds", 0, "HTTP timeout in seconds")
	profile := fs.String("profile", "", "Profile name to modify (defaults to active)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	res, err := a.resolveConfig()
	if err != nil {
		return err
	}
	fileCfg, err := config.Load(res.ConfigPath)
	if err != nil {
		return err
	}
	target := strings.TrimSpace(*profile)
	if target == "" {
		target = res.ProfileName
	}
	p := fileCfg.EnsureProfile(target)
	if *urlVal != "" {
		p.URL = strings.TrimRight(strings.TrimSpace(*urlVal), "/")
	}
	if *tokenVal != "" {
		p.Token = strings.TrimSpace(*tokenVal)
	}
	if *sessionVal != "" {
		p.Session = strings.TrimSpace(*sessionVal)
	}
	if *nodeVal != "" {
		p.DefaultNode = strings.TrimSpace(*nodeVal)
	}
	if *timeoutSec > 0 {
		p.TimeoutSeconds = *timeoutSec
	}
	if err := config.Save(res.ConfigPath, fileCfg); err != nil {
		return err
	}
	out := map[string]any{"ok": true, "profile": target, "config_path": res.ConfigPath}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, out)
	}
	if a.format == FormatJSONL {
		return writeJSONLine(a.stdout, out)
	}
	fmt.Fprintf(a.stdout, "Saved profile %q to %s\n", target, res.ConfigPath)
	return nil
}

func (a *App) configUse(args []string) error {
	if len(args) != 1 || strings.TrimSpace(args[0]) == "" {
		return errors.New("usage: nexusdock-cli config use <profile>")
	}
	res, err := a.resolveConfig()
	if err != nil {
		return err
	}
	fileCfg, err := config.Load(res.ConfigPath)
	if err != nil {
		return err
	}
	target := strings.TrimSpace(args[0])
	fileCfg.EnsureProfile(target)
	fileCfg.ActiveProfile = target
	if err := config.Save(res.ConfigPath, fileCfg); err != nil {
		return err
	}
	if a.format == FormatJSON || a.format == FormatJSONL {
		return writeJSONLine(a.stdout, map[string]any{"ok": true, "active_profile": target})
	}
	fmt.Fprintf(a.stdout, "Switched active profile to %q\n", target)
	return nil
}

func (a *App) configDelete(args []string) error {
	if len(args) != 1 || strings.TrimSpace(args[0]) == "" {
		return errors.New("usage: nexusdock-cli config delete <profile>")
	}
	res, err := a.resolveConfig()
	if err != nil {
		return err
	}
	fileCfg, err := config.Load(res.ConfigPath)
	if err != nil {
		return err
	}
	target := strings.TrimSpace(args[0])
	delete(fileCfg.Profiles, target)
	if fileCfg.ActiveProfile == target {
		fileCfg.ActiveProfile = config.DefaultProfileName
	}
	if err := config.Save(res.ConfigPath, fileCfg); err != nil {
		return err
	}
	if a.format == FormatJSON || a.format == FormatJSONL {
		return writeJSONLine(a.stdout, map[string]any{"ok": true, "deleted": target})
	}
	fmt.Fprintf(a.stdout, "Deleted profile %q\n", target)
	return nil
}

package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"strings"

	"github.com/uvwt/nexusdock-workers/cli/internal/config"
)

func (a *App) runHealth(ctx context.Context, _ []string) error {
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	res, err := c.Health(ctx)
	if err != nil {
		return err
	}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, res)
	}
	if a.format == FormatJSONL {
		return writeJSONLine(a.stdout, res)
	}
	fmt.Fprintf(a.stdout, "ok=%v service=%s edition=%s version=%s\n", res.OK, res.Service, res.Edition, res.Version)
	return nil
}

func (a *App) runReady(ctx context.Context, _ []string) error {
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	raw, err := c.Ready(ctx)
	if err != nil {
		return err
	}
	return writeRawJSON(a.stdout, raw, a.format)
}

func (a *App) runStatus(ctx context.Context, _ []string) error {
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	raw, err := c.SystemStatus(ctx)
	if err != nil {
		return err
	}
	return writeRawJSON(a.stdout, raw, a.format)
}

func (a *App) runOps(ctx context.Context, _ []string) error {
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	raw, err := c.SystemOps(ctx)
	if err != nil {
		return err
	}
	return writeRawJSON(a.stdout, raw, a.format)
}

func (a *App) runUsage(ctx context.Context, _ []string) error {
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	raw, err := c.SystemUsage(ctx)
	if err != nil {
		return err
	}
	return writeRawJSON(a.stdout, raw, a.format)
}

func (a *App) runLogin(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	fs.SetOutput(a.stderr)
	username := fs.String("username", "", "Admin username (or NEXUS_USERNAME)")
	password := fs.String("password", "", "Admin password (or NEXUS_PASSWORD)")
	remember := fs.Bool("remember", true, "Request persistent session cookie")
	fetchToken := fs.Bool("fetch-token", true, "Also fetch and store the MCP Bearer token")
	noSave := fs.Bool("no-save", false, "Do not persist session/token into config file")
	if err := fs.Parse(args); err != nil {
		return err
	}

	u := strings.TrimSpace(*username)
	if u == "" {
		u = strings.TrimSpace(os.Getenv("NEXUS_USERNAME"))
	}
	p := *password
	if p == "" {
		p = os.Getenv("NEXUS_PASSWORD")
	}
	if u == "" || p == "" {
		return errors.New("login requires --username and --password (or NEXUS_USERNAME / NEXUS_PASSWORD)")
	}

	c, cfg, err := a.newClient()
	if err != nil {
		return err
	}
	loginRes, err := c.Login(ctx, u, p, *remember)
	if err != nil {
		return err
	}

	var mcpTok string
	if *fetchToken {
		if tok, err := c.GetMCPToken(ctx); err == nil && tok != "" {
			mcpTok = tok
		}
	}

	if !*noSave {
		fileCfg, err := config.Load(cfg.ConfigPath)
		if err != nil {
			return err
		}
		prof := fileCfg.EnsureProfile(cfg.ProfileName)
		prof.URL = cfg.URL
		prof.Session = loginRes.SessionToken
		prof.CSRFToken = loginRes.CSRFToken
		if mcpTok != "" {
			prof.Token = mcpTok
		}
		if err := config.Save(cfg.ConfigPath, fileCfg); err != nil {
			return err
		}
	}

	out := map[string]any{
		"ok":          true,
		"profile":     cfg.ProfileName,
		"username":    loginRes.Session.Username,
		"user_id":     loginRes.Session.UserID,
		"token_saved": mcpTok != "" && !*noSave,
		"saved":       !*noSave,
	}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, out)
	}
	if a.format == FormatJSONL {
		return writeJSONLine(a.stdout, out)
	}
	fmt.Fprintf(a.stdout, "Logged in as %s (profile %q, mcp_token_saved=%v)\n", loginRes.Session.Username, cfg.ProfileName, mcpTok != "" && !*noSave)
	return nil
}

func (a *App) runLogout(ctx context.Context, _ []string) error {
	c, cfg, err := a.newClient()
	if err != nil {
		return err
	}
	if c.HasSession() {
		if err := c.Logout(ctx); err != nil {
			return err
		}
	}
	fileCfg, err := config.Load(cfg.ConfigPath)
	if err == nil {
		if prof := fileCfg.Profiles[cfg.ProfileName]; prof != nil {
			prof.Session = ""
			prof.CSRFToken = ""
			_ = config.Save(cfg.ConfigPath, fileCfg)
		}
	}
	if a.format == FormatJSON || a.format == FormatJSONL {
		return writeJSONLine(a.stdout, map[string]any{"ok": true})
	}
	fmt.Fprintln(a.stdout, "Logged out.")
	return nil
}

func (a *App) runWhoami(ctx context.Context, _ []string) error {
	c, _, err := a.newClient()
	if err != nil {
		return err
	}
	sess, err := c.Session(ctx)
	if err != nil {
		return err
	}
	if a.format == FormatJSON {
		return writeJSON(a.stdout, sess)
	}
	if a.format == FormatJSONL {
		return writeJSONLine(a.stdout, sess)
	}
	fmt.Fprintf(a.stdout, "user=%s id=%s must_change_password=%v\n", sess.Username, sess.UserID, sess.MustChangePassword)
	return nil
}

func (a *App) runToken(ctx context.Context, args []string) error {
	sub := "show"
	if len(args) > 0 {
		sub = args[0]
	}
	c, cfg, err := a.newClient()
	if err != nil {
		return err
	}
	switch sub {
	case "show", "get":
		tok, err := c.GetMCPToken(ctx)
		if err != nil {
			return err
		}
		if a.format == FormatJSON {
			return writeJSON(a.stdout, map[string]any{"ok": true, "token": tok})
		}
		if a.format == FormatJSONL {
			return writeJSONLine(a.stdout, map[string]any{"ok": true, "token": tok})
		}
		fmt.Fprintln(a.stdout, tok)
		return nil
	case "reset":
		tok, err := c.ResetMCPToken(ctx)
		if err != nil {
			return err
		}
		if fileCfg, err := config.Load(cfg.ConfigPath); err == nil {
			prof := fileCfg.EnsureProfile(cfg.ProfileName)
			prof.Token = tok
			_ = config.Save(cfg.ConfigPath, fileCfg)
		}
		if a.format == FormatJSON {
			return writeJSON(a.stdout, map[string]any{"ok": true, "token": tok})
		}
		if a.format == FormatJSONL {
			return writeJSONLine(a.stdout, map[string]any{"ok": true, "token": tok})
		}
		fmt.Fprintln(a.stdout, tok)
		return nil
	default:
		return fmt.Errorf("unknown token subcommand %q (expected show or reset)", sub)
	}
}

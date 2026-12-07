package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	DefaultProfileName = "default"
	DefaultTimeout     = 30 * time.Second
)

// Profile holds connection and auth settings for one NexusDock Workers instance.
type Profile struct {
	URL            string `json:"url,omitempty"`
	Token          string `json:"token,omitempty"`
	Session        string `json:"session,omitempty"`
	CSRFToken      string `json:"csrf_token,omitempty"`
	DefaultNode    string `json:"default_node,omitempty"`
	TimeoutSeconds int    `json:"timeout_seconds,omitempty"`
}

// File is the persisted multi-profile configuration file.
type File struct {
	ActiveProfile string              `json:"active_profile,omitempty"`
	Profiles      map[string]*Profile `json:"profiles,omitempty"`
}

// Resolved is the effective runtime configuration after merging file, env, and CLI flags.
type Resolved struct {
	ProfileName string
	URL         string
	Token       string
	Session     string
	CSRFToken   string
	DefaultNode string
	Timeout     time.Duration
	ConfigPath  string
}

// Overrides represents explicit CLI flag overrides.
type Overrides struct {
	ConfigPath  string
	ProfileName string
	URL         string
	Token       string
	Session     string
	DefaultNode string
	Timeout     time.Duration
}

// DefaultPath returns ~/.config/nexusdock-cli/config.json (or $XDG_CONFIG_HOME/nexusdock-cli/config.json).
func DefaultPath() (string, error) {
	if envPath := strings.TrimSpace(os.Getenv("NEXUS_CONFIG")); envPath != "" {
		return envPath, nil
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); xdg != "" {
		return filepath.Join(xdg, "nexusdock-cli", "config.json"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home directory: %w", err)
	}
	return filepath.Join(home, ".config", "nexusdock-cli", "config.json"), nil
}

// Load reads a config file; missing file returns an empty initialized File.
func Load(path string) (*File, error) {
	if path == "" {
		var err error
		path, err = DefaultPath()
		if err != nil {
			return nil, err
		}
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return &File{
				ActiveProfile: DefaultProfileName,
				Profiles:      map[string]*Profile{},
			}, nil
		}
		return nil, fmt.Errorf("read config %s: %w", path, err)
	}
	var cfg File
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, fmt.Errorf("parse config %s: %w", path, err)
	}
	if cfg.Profiles == nil {
		cfg.Profiles = map[string]*Profile{}
	}
	if cfg.ActiveProfile == "" {
		cfg.ActiveProfile = DefaultProfileName
	}
	return &cfg, nil
}

// Save writes the config file atomically with 0600 permissions.
func Save(path string, cfg *File) error {
	if path == "" {
		var err error
		path, err = DefaultPath()
		if err != nil {
			return err
		}
	}
	if cfg.Profiles == nil {
		cfg.Profiles = map[string]*Profile{}
	}
	if cfg.ActiveProfile == "" {
		cfg.ActiveProfile = DefaultProfileName
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create config dir %s: %w", dir, err)
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal config: %w", err)
	}
	raw = append(raw, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return fmt.Errorf("write temp config: %w", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("rename config: %w", err)
	}
	return nil
}

// EnsureProfile returns the named profile, creating an empty one if absent.
func (f *File) EnsureProfile(name string) *Profile {
	if name == "" {
		name = f.ActiveProfile
	}
	if name == "" {
		name = DefaultProfileName
	}
	if f.Profiles == nil {
		f.Profiles = map[string]*Profile{}
	}
	p, ok := f.Profiles[name]
	if !ok || p == nil {
		p = &Profile{}
		f.Profiles[name] = p
	}
	return p
}

// Resolve merges config file < environment variables < explicit CLI overrides.
func Resolve(ov Overrides) (*Resolved, error) {
	path := strings.TrimSpace(ov.ConfigPath)
	if path == "" {
		var err error
		path, err = DefaultPath()
		if err != nil {
			return nil, err
		}
	}
	fileCfg, err := Load(path)
	if err != nil {
		return nil, err
	}

	profileName := strings.TrimSpace(ov.ProfileName)
	if profileName == "" {
		profileName = strings.TrimSpace(os.Getenv("NEXUS_PROFILE"))
	}
	if profileName == "" {
		profileName = fileCfg.ActiveProfile
	}
	if profileName == "" {
		profileName = DefaultProfileName
	}

	res := &Resolved{
		ProfileName: profileName,
		Timeout:     DefaultTimeout,
		ConfigPath:  path,
	}

	if p := fileCfg.Profiles[profileName]; p != nil {
		res.URL = strings.TrimRight(strings.TrimSpace(p.URL), "/")
		res.Token = strings.TrimSpace(p.Token)
		res.Session = strings.TrimSpace(p.Session)
		res.CSRFToken = strings.TrimSpace(p.CSRFToken)
		res.DefaultNode = strings.TrimSpace(p.DefaultNode)
		if p.TimeoutSeconds > 0 {
			res.Timeout = time.Duration(p.TimeoutSeconds) * time.Second
		}
	}

	// Environment variables override file config.
	if v := strings.TrimSpace(os.Getenv("NEXUS_URL")); v != "" {
		res.URL = strings.TrimRight(v, "/")
	}
	if v := strings.TrimSpace(os.Getenv("NEXUS_TOKEN")); v != "" {
		res.Token = v
	}
	if v := strings.TrimSpace(os.Getenv("NEXUS_SESSION")); v != "" {
		res.Session = v
	}
	if v := strings.TrimSpace(os.Getenv("NEXUS_CSRF_TOKEN")); v != "" {
		res.CSRFToken = v
	}
	if v := strings.TrimSpace(os.Getenv("NEXUS_NODE")); v != "" {
		res.DefaultNode = v
	}
	if v := strings.TrimSpace(os.Getenv("NEXUS_TIMEOUT")); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			res.Timeout = d
		}
	}

	// Explicit CLI flags override env and file.
	if v := strings.TrimSpace(ov.URL); v != "" {
		res.URL = strings.TrimRight(v, "/")
	}
	if v := strings.TrimSpace(ov.Token); v != "" {
		res.Token = v
	}
	if v := strings.TrimSpace(ov.Session); v != "" {
		res.Session = v
	}
	if v := strings.TrimSpace(ov.DefaultNode); v != "" {
		res.DefaultNode = v
	}
	if ov.Timeout > 0 {
		res.Timeout = ov.Timeout
	}

	return res, nil
}

// RedactToken masks a secret token for safe display.
func RedactToken(tok string) string {
	tok = strings.TrimSpace(tok)
	if tok == "" {
		return ""
	}
	if len(tok) <= 8 {
		return "****"
	}
	return tok[:4] + "..." + tok[len(tok)-4:]
}

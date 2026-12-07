package config

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func clearNexusEnv(t *testing.T) {
	t.Helper()
	for _, k := range []string{
		"NEXUS_CONFIG",
		"NEXUS_PROFILE",
		"NEXUS_URL",
		"NEXUS_TOKEN",
		"NEXUS_SESSION",
		"NEXUS_CSRF_TOKEN",
		"NEXUS_NODE",
		"NEXUS_TIMEOUT",
		"XDG_CONFIG_HOME",
	} {
		t.Setenv(k, "")
	}
}

func TestDefaultPath(t *testing.T) {
	clearNexusEnv(t)

	t.Run("NEXUS_CONFIG takes precedence", func(t *testing.T) {
		clearNexusEnv(t)
		t.Setenv("NEXUS_CONFIG", "/tmp/custom-nexus.json")
		t.Setenv("XDG_CONFIG_HOME", "/tmp/xdg")
		got, err := DefaultPath()
		if err != nil {
			t.Fatalf("DefaultPath() error = %v", err)
		}
		if got != "/tmp/custom-nexus.json" {
			t.Fatalf("DefaultPath() = %q, want %q", got, "/tmp/custom-nexus.json")
		}
	})

	t.Run("XDG_CONFIG_HOME used when NEXUS_CONFIG unset", func(t *testing.T) {
		clearNexusEnv(t)
		t.Setenv("XDG_CONFIG_HOME", "/tmp/xdg-home")
		got, err := DefaultPath()
		if err != nil {
			t.Fatalf("DefaultPath() error = %v", err)
		}
		want := filepath.Join("/tmp/xdg-home", "nexusdock-cli", "config.json")
		if got != want {
			t.Fatalf("DefaultPath() = %q, want %q", got, want)
		}
	})

	t.Run("falls back to user home .config", func(t *testing.T) {
		clearNexusEnv(t)
		got, err := DefaultPath()
		if err != nil {
			t.Fatalf("DefaultPath() error = %v", err)
		}
		home, err := os.UserHomeDir()
		if err != nil {
			t.Fatalf("UserHomeDir() error = %v", err)
		}
		want := filepath.Join(home, ".config", "nexusdock-cli", "config.json")
		if got != want {
			t.Fatalf("DefaultPath() = %q, want %q", got, want)
		}
	})
}

func TestLoadMissingFileReturnsInitializedDefault(t *testing.T) {
	clearNexusEnv(t)
	missing := filepath.Join(t.TempDir(), "does-not-exist", "config.json")

	cfg, err := Load(missing)
	if err != nil {
		t.Fatalf("Load(missing) error = %v, want nil", err)
	}
	if cfg == nil {
		t.Fatal("Load(missing) returned nil *File")
	}
	if cfg.ActiveProfile != DefaultProfileName {
		t.Errorf("ActiveProfile = %q, want %q", cfg.ActiveProfile, DefaultProfileName)
	}
	if cfg.Profiles == nil {
		t.Fatal("Profiles map is nil, want initialized non-nil map")
	}
	if len(cfg.Profiles) != 0 {
		t.Errorf("len(Profiles) = %d, want 0", len(cfg.Profiles))
	}
}

func TestLoadEdgeCases(t *testing.T) {
	clearNexusEnv(t)

	t.Run("empty json object initializes defaults", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(p, []byte("{}"), 0o600); err != nil {
			t.Fatalf("write file: %v", err)
		}
		cfg, err := Load(p)
		if err != nil {
			t.Fatalf("Load() error = %v", err)
		}
		if cfg.ActiveProfile != DefaultProfileName {
			t.Errorf("ActiveProfile = %q, want %q", cfg.ActiveProfile, DefaultProfileName)
		}
		if cfg.Profiles == nil {
			t.Error("Profiles is nil, want initialized map")
		}
	})

	t.Run("malformed json returns error", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "bad.json")
		if err := os.WriteFile(p, []byte("{not-json"), 0o600); err != nil {
			t.Fatalf("write file: %v", err)
		}
		if _, err := Load(p); err == nil {
			t.Fatal("Load(malformed) error = nil, want non-nil")
		}
	})
}

func TestSaveAndLoadRoundtripPermissionsAndMultiProfile(t *testing.T) {
	clearNexusEnv(t)
	dir := filepath.Join(t.TempDir(), "nested", "cfg")
	path := filepath.Join(dir, "config.json")

	orig := &File{
		ActiveProfile: "prod",
		Profiles: map[string]*Profile{
			"default": {
				URL:            "http://127.0.0.1:8787",
				Token:          "tok_dev_1234567890",
				DefaultNode:    "node_local",
				TimeoutSeconds: 15,
			},
			"prod": {
				URL:            "https://nexus.example.com",
				Token:          "tok_prod_abcdefghij",
				Session:        "sess_prod_secret",
				CSRFToken:      "csrf_prod_xyz",
				DefaultNode:    "node_prod_01",
				TimeoutSeconds: 45,
			},
			"staging": {
				URL:         "https://staging.nexus.example.com",
				Session:     "sess_staging",
				DefaultNode: "MacMini-Staging",
			},
		},
	}

	if err := Save(path, orig); err != nil {
		t.Fatalf("Save() error = %v", err)
	}

	// Verify file permissions are 0600 (on POSIX systems).
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("Stat(%s) error = %v", path, err)
	}
	if runtime.GOOS != "windows" {
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Errorf("file perm = %04o, want 0600", perm)
		}
		dirInfo, err := os.Stat(dir)
		if err != nil {
			t.Fatalf("Stat(%s) error = %v", dir, err)
		}
		if perm := dirInfo.Mode().Perm(); perm != 0o700 {
			t.Errorf("dir perm = %04o, want 0700", perm)
		}
	}

	// Ensure temp file was cleaned up / renamed.
	if _, err := os.Stat(path + ".tmp"); !os.IsNotExist(err) {
		t.Errorf("temp file %s.tmp still exists", path)
	}

	loaded, err := Load(path)
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if loaded.ActiveProfile != orig.ActiveProfile {
		t.Errorf("ActiveProfile = %q, want %q", loaded.ActiveProfile, orig.ActiveProfile)
	}
	if len(loaded.Profiles) != len(orig.Profiles) {
		t.Fatalf("len(Profiles) = %d, want %d", len(loaded.Profiles), len(orig.Profiles))
	}
	for name, want := range orig.Profiles {
		got, ok := loaded.Profiles[name]
		if !ok || got == nil {
			t.Fatalf("missing profile %q after Load", name)
		}
		if *got != *want {
			t.Errorf("profile %q = %+v, want %+v", name, *got, *want)
		}
	}
}

func TestEnsureProfile(t *testing.T) {
	f := &File{}
	p := f.EnsureProfile("")
	if p == nil {
		t.Fatal("EnsureProfile(\"\") returned nil")
	}
	if f.Profiles[DefaultProfileName] != p {
		t.Error("expected default profile entry to be created")
	}

	f.ActiveProfile = "work"
	pw := f.EnsureProfile("")
	pw.URL = "https://work.example.com"
	if f.Profiles["work"] != pw {
		t.Error("expected active profile 'work' to be used")
	}
	if got := f.EnsureProfile("work"); got.URL != "https://work.example.com" {
		t.Errorf("re-fetching profile 'work' got URL %q, want %q", got.URL, "https://work.example.com")
	}
}

func TestResolvePrecedence(t *testing.T) {
	cfgPath := filepath.Join(t.TempDir(), "config.json")
	fileCfg := &File{
		ActiveProfile: "default",
		Profiles: map[string]*Profile{
			"default": {
				URL:            "https://file-default.example.com///",
				Token:          "file_default_token",
				Session:        "file_default_session",
				CSRFToken:      "file_default_csrf",
				DefaultNode:    "node_file_default",
				TimeoutSeconds: 20,
			},
			"staging": {
				URL:            "https://file-staging.example.com/",
				Token:          "file_staging_token",
				Session:        "file_staging_session",
				CSRFToken:      "file_staging_csrf",
				DefaultNode:    "node_file_staging",
				TimeoutSeconds: 40,
			},
			"cli": {
				URL:            "https://file-cli.example.com",
				Token:          "file_cli_token",
				Session:        "file_cli_session",
				CSRFToken:      "file_cli_csrf",
				DefaultNode:    "node_file_cli",
				TimeoutSeconds: 50,
			},
		},
	}
	if err := Save(cfgPath, fileCfg); err != nil {
		t.Fatalf("Save() error = %v", err)
	}

	t.Run("config file only", func(t *testing.T) {
		clearNexusEnv(t)
		res, err := Resolve(Overrides{ConfigPath: cfgPath})
		if err != nil {
			t.Fatalf("Resolve() error = %v", err)
		}
		if res.ProfileName != "default" {
			t.Errorf("ProfileName = %q, want default", res.ProfileName)
		}
		if res.URL != "https://file-default.example.com" {
			t.Errorf("URL = %q, want trimmed URL", res.URL)
		}
		if res.Token != "file_default_token" {
			t.Errorf("Token = %q, want file_default_token", res.Token)
		}
		if res.Session != "file_default_session" {
			t.Errorf("Session = %q, want file_default_session", res.Session)
		}
		if res.CSRFToken != "file_default_csrf" {
			t.Errorf("CSRFToken = %q, want file_default_csrf", res.CSRFToken)
		}
		if res.DefaultNode != "node_file_default" {
			t.Errorf("DefaultNode = %q, want node_file_default", res.DefaultNode)
		}
		if res.Timeout != 20*time.Second {
			t.Errorf("Timeout = %v, want 20s", res.Timeout)
		}
		if res.ConfigPath != cfgPath {
			t.Errorf("ConfigPath = %q, want %q", res.ConfigPath, cfgPath)
		}
	})

	t.Run("NEXUS_PROFILE selects profile from config file", func(t *testing.T) {
		clearNexusEnv(t)
		t.Setenv("NEXUS_PROFILE", "staging")
		res, err := Resolve(Overrides{ConfigPath: cfgPath})
		if err != nil {
			t.Fatalf("Resolve() error = %v", err)
		}
		if res.ProfileName != "staging" {
			t.Errorf("ProfileName = %q, want staging", res.ProfileName)
		}
		if res.URL != "https://file-staging.example.com" {
			t.Errorf("URL = %q, want https://file-staging.example.com", res.URL)
		}
		if res.Token != "file_staging_token" {
			t.Errorf("Token = %q, want file_staging_token", res.Token)
		}
		if res.Timeout != 40*time.Second {
			t.Errorf("Timeout = %v, want 40s", res.Timeout)
		}
	})

	t.Run("env vars override config file", func(t *testing.T) {
		clearNexusEnv(t)
		t.Setenv("NEXUS_PROFILE", "staging")
		t.Setenv("NEXUS_URL", "https://env.example.com/")
		t.Setenv("NEXUS_TOKEN", "env_token")
		t.Setenv("NEXUS_SESSION", "env_session")
		t.Setenv("NEXUS_CSRF_TOKEN", "env_csrf")
		t.Setenv("NEXUS_NODE", "node_env")
		t.Setenv("NEXUS_TIMEOUT", "12s")

		res, err := Resolve(Overrides{ConfigPath: cfgPath})
		if err != nil {
			t.Fatalf("Resolve() error = %v", err)
		}
		if res.ProfileName != "staging" {
			t.Errorf("ProfileName = %q, want staging", res.ProfileName)
		}
		if res.URL != "https://env.example.com" {
			t.Errorf("URL = %q, want https://env.example.com", res.URL)
		}
		if res.Token != "env_token" {
			t.Errorf("Token = %q, want env_token", res.Token)
		}
		if res.Session != "env_session" {
			t.Errorf("Session = %q, want env_session", res.Session)
		}
		if res.CSRFToken != "env_csrf" {
			t.Errorf("CSRFToken = %q, want env_csrf", res.CSRFToken)
		}
		if res.DefaultNode != "node_env" {
			t.Errorf("DefaultNode = %q, want node_env", res.DefaultNode)
		}
		if res.Timeout != 12*time.Second {
			t.Errorf("Timeout = %v, want 12s", res.Timeout)
		}
	})

	t.Run("explicit CLI overrides beat both env vars and config file", func(t *testing.T) {
		clearNexusEnv(t)
		t.Setenv("NEXUS_PROFILE", "staging")
		t.Setenv("NEXUS_URL", "https://env.example.com")
		t.Setenv("NEXUS_TOKEN", "env_token")
		t.Setenv("NEXUS_SESSION", "env_session")
		t.Setenv("NEXUS_NODE", "node_env")
		t.Setenv("NEXUS_TIMEOUT", "12s")

		res, err := Resolve(Overrides{
			ConfigPath:  cfgPath,
			ProfileName: "cli",
			URL:         "https://cli.example.com//",
			Token:       "cli_token",
			Session:     "cli_session",
			DefaultNode: "node_cli",
			Timeout:     90 * time.Second,
		})
		if err != nil {
			t.Fatalf("Resolve() error = %v", err)
		}
		if res.ProfileName != "cli" {
			t.Errorf("ProfileName = %q, want cli", res.ProfileName)
		}
		if res.URL != "https://cli.example.com" {
			t.Errorf("URL = %q, want https://cli.example.com", res.URL)
		}
		if res.Token != "cli_token" {
			t.Errorf("Token = %q, want cli_token", res.Token)
		}
		if res.Session != "cli_session" {
			t.Errorf("Session = %q, want cli_session", res.Session)
		}
		// CSRF comes from the selected "cli" profile since no env/flag overrode it.
		if res.CSRFToken != "file_cli_csrf" {
			t.Errorf("CSRFToken = %q, want file_cli_csrf", res.CSRFToken)
		}
		if res.DefaultNode != "node_cli" {
			t.Errorf("DefaultNode = %q, want node_cli", res.DefaultNode)
		}
		if res.Timeout != 90*time.Second {
			t.Errorf("Timeout = %v, want 90s", res.Timeout)
		}
	})

	t.Run("invalid NEXUS_TIMEOUT is ignored and missing file uses DefaultTimeout", func(t *testing.T) {
		clearNexusEnv(t)
		t.Setenv("NEXUS_TIMEOUT", "not-a-duration")
		missing := filepath.Join(t.TempDir(), "missing.json")
		res, err := Resolve(Overrides{ConfigPath: missing})
		if err != nil {
			t.Fatalf("Resolve() error = %v", err)
		}
		if res.Timeout != DefaultTimeout {
			t.Errorf("Timeout = %v, want %v", res.Timeout, DefaultTimeout)
		}
	})
}

func TestRedactToken(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want string
	}{
		{name: "empty", in: "", want: ""},
		{name: "whitespace only", in: "   \t\n ", want: ""},
		{name: "1 char", in: "a", want: "****"},
		{name: "4 chars", in: "abcd", want: "****"},
		{name: "8 chars boundary", in: "12345678", want: "****"},
		{name: "8 chars with spaces", in: "  12345678  ", want: "****"},
		{name: "9 chars boundary", in: "123456789", want: "1234...6789"},
		{name: "normal token", in: "nd_live_abcdef123456", want: "nd_l...3456"},
		{name: "normal token trimmed", in: "  tok_secret_value_9999  ", want: "tok_...9999"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := RedactToken(tc.in)
			if got != tc.want {
				t.Errorf("RedactToken(%q) = %q, want %q", tc.in, got, tc.want)
			}
			if tc.in != "" && strings.TrimSpace(tc.in) != "" && got == strings.TrimSpace(tc.in) {
				t.Errorf("RedactToken(%q) did not mask input", tc.in)
			}
		})
	}
}

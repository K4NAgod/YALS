package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadConfigTLS(t *testing.T) {
	cases := []struct {
		name    string
		yaml    string
		wantTLS bool
		wantErr bool
	}{
		{"default plaintext", "server:\n  port: 8080\n", false, false},
		{"explicit false", "server:\n  port: 8080\n  tls: false\n", false, false},
		{"quoted false", "server:\n  port: 8080\n  tls: \"false\"\n", false, false},
		{"tls with paths", "server:\n  port: 8080\n  tls: true\n  cert_path: /c.pem\n  key_path: /k.pem\n", true, false},
		{"quoted true", "server:\n  port: 8080\n  tls: \"true\"\n  cert_path: /c.pem\n  key_path: /k.pem\n", true, false},
		{"tls without cert", "server:\n  port: 8080\n  tls: true\n", false, true},
		{"tls without key", "server:\n  port: 8080\n  tls: true\n  cert_path: /c.pem\n", false, true},
		{"invalid bool", "server:\n  port: 8080\n  tls: maybe\n", false, true},
		{"bad port", "server:\n  port: 70000\n", false, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config.yaml")
			if err := os.WriteFile(path, []byte(tc.yaml), 0o600); err != nil {
				t.Fatal(err)
			}
			cfg, err := LoadConfig(path)
			if tc.wantErr {
				if err == nil {
					t.Fatal("expected error")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if bool(cfg.Server.TLS) != tc.wantTLS {
				t.Errorf("tls = %v, want %v", cfg.Server.TLS, tc.wantTLS)
			}
		})
	}
}

func TestLoadConfigLegacyKeys(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	_ = os.WriteFile(path, []byte("server:\n  port: 8080\n  transport: tls\n  trust_proxy_headers: true\n"), 0o600)
	cfg, err := LoadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.LegacyKeys) != 2 {
		t.Fatalf("legacy keys = %v, want 2 entries", cfg.LegacyKeys)
	}
}

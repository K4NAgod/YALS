package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadConfigTransport(t *testing.T) {
	cases := []struct {
		yaml    string
		want    string
		wantErr bool
	}{
		{"server:\n  port: 1\n", TransportTLS, false},
		{"server:\n  transport: tls\n", TransportTLS, false},
		{"server:\n  transport: H2C\n", TransportH2C, false},
		{"server:\n  transport: http\n", "", true},
	}
	for _, tc := range cases {
		path := filepath.Join(t.TempDir(), "config.yaml")
		if err := os.WriteFile(path, []byte(tc.yaml), 0o600); err != nil {
			t.Fatal(err)
		}
		cfg, err := LoadConfig(path)
		if tc.wantErr {
			if err == nil {
				t.Errorf("%q: expected error", tc.yaml)
			}
			continue
		}
		if err != nil {
			t.Fatalf("%q: %v", tc.yaml, err)
		}
		if cfg.Server.Transport != tc.want {
			t.Errorf("%q: transport = %q, want %q", tc.yaml, cfg.Server.Transport, tc.want)
		}
	}
}

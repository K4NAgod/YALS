package config

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

// Config represents the file-based server bootstrap configuration.
type Config struct {
	Server struct {
		Host     string `yaml:"host"`
		Port     int    `yaml:"port"`
		Password string `yaml:"password"`
		LogLevel string `yaml:"log_level"`
		// TLS serves HTTPS with the certificate at CertPath/KeyPath. When false
		// the port speaks plain HTTP/1.1 plus cleartext HTTP/2 (h2c), for running
		// behind a reverse proxy that terminates TLS.
		TLS      Bool   `yaml:"tls"`
		CertPath string `yaml:"cert_path"`
		KeyPath  string `yaml:"key_path"`
	} `yaml:"server"`

	Database struct {
		Path string `yaml:"path"`
	} `yaml:"database"`

	// LegacyKeys lists settings from older releases found in the file that no
	// longer have any effect, so startup can point them out.
	LegacyKeys []string `yaml:"-"`
}

// legacyServerKeys are server settings removed in favor of tls/cert_path/key_path.
var legacyServerKeys = []string{"transport", "trust_proxy_headers"}

// RuntimeSettings represents hot-reloadable server runtime options.
type RuntimeSettings struct {
	GRPC struct {
		PingInterval int `json:"ping_interval"`
		PongWait     int `json:"pong_wait"`
	} `json:"grpc"`

	RateLimit struct {
		Enabled     bool `json:"enabled"`
		MaxCommands int  `json:"max_commands"`
		TimeWindow  int  `json:"time_window"`
	} `json:"rate_limit"`
}

// AgentDetails represents additional agent information.
type AgentDetails struct {
	Location    string `yaml:"location" json:"location"`
	Datacenter  string `yaml:"datacenter" json:"datacenter"`
	TestIP      string `yaml:"test_ip" json:"test_ip"`
	Description string `yaml:"description" json:"description"`
}

// LoadConfig loads configuration from the specified file.
func LoadConfig(filename string) (*Config, error) {
	data, err := os.ReadFile(filename)
	if err != nil {
		return nil, fmt.Errorf("error reading config file: %w", err)
	}

	var config Config
	if err := yaml.Unmarshal(data, &config); err != nil {
		return nil, fmt.Errorf("error parsing config file: %w", err)
	}

	if config.Server.LogLevel == "" {
		config.Server.LogLevel = "info"
	}
	var raw struct {
		Server map[string]any `yaml:"server"`
	}
	if yaml.Unmarshal(data, &raw) == nil {
		for _, key := range legacyServerKeys {
			if _, ok := raw.Server[key]; ok {
				config.LegacyKeys = append(config.LegacyKeys, "server."+key)
			}
		}
	}

	config.Server.CertPath = strings.TrimSpace(config.Server.CertPath)
	config.Server.KeyPath = strings.TrimSpace(config.Server.KeyPath)
	if config.Server.TLS && (config.Server.CertPath == "" || config.Server.KeyPath == "") {
		return nil, fmt.Errorf("server.tls is enabled: server.cert_path and server.key_path are required")
	}
	if config.Server.Port <= 0 || config.Server.Port > 65535 {
		return nil, fmt.Errorf("invalid server.port %d", config.Server.Port)
	}
	if config.Database.Path == "" {
		config.Database.Path = filepath.Clean("./data/yals.db")
	}

	globalConfig = &config
	return &config, nil
}

// DefaultRuntimeSettings returns normalized built-in runtime defaults.
func (c *Config) DefaultRuntimeSettings() RuntimeSettings {
	settings := RuntimeSettings{}
	NormalizeRuntimeSettings(&settings)
	return settings
}

// NormalizeRuntimeSettings applies safe defaults and constraints.
func NormalizeRuntimeSettings(settings *RuntimeSettings) {
	if settings == nil {
		return
	}
	if settings.GRPC.PingInterval <= 0 {
		settings.GRPC.PingInterval = 30
	}
	if settings.GRPC.PongWait <= 0 {
		settings.GRPC.PongWait = 60
	}
	if settings.RateLimit.MaxCommands <= 0 {
		settings.RateLimit.MaxCommands = 10
	}
	if settings.RateLimit.TimeWindow <= 0 {
		settings.RateLimit.TimeWindow = 60
	}
}

// Global configuration instance.
var globalConfig *Config

// GetConfig returns the current bootstrap configuration.
func GetConfig() *Config {
	return globalConfig
}

// Bool is a YAML boolean that also accepts the quoted forms "true"/"false"
// (and yes/no, on/off, 1/0), so `tls: "true"` and `tls: true` behave the same.
type Bool bool

// UnmarshalYAML implements yaml.Unmarshaler.
func (b *Bool) UnmarshalYAML(node *yaml.Node) error {
	if node.Kind != yaml.ScalarNode {
		return fmt.Errorf("line %d: expected true or false", node.Line)
	}
	switch strings.ToLower(strings.TrimSpace(node.Value)) {
	case "true", "yes", "on", "1":
		*b = true
	case "false", "no", "off", "0", "":
		*b = false
	default:
		return fmt.Errorf("line %d: expected true or false, got %q", node.Line, node.Value)
	}
	return nil
}

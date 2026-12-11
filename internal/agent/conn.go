package agent

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"YALS/internal/config"
	"YALS/internal/logger"
	"YALS/internal/plugin"
	"YALS/internal/proto"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/keepalive"
	"google.golang.org/grpc/metadata"
)

// TLSOptions controls how the agent connects to the server.
type TLSOptions struct {
	// Plaintext dials over cleartext HTTP/2 (h2c), for a server with tls: false
	// reached directly on a trusted network.
	Plaintext bool
	// CAFile is a PEM bundle trusted in addition to the system roots, e.g. for a
	// self-signed or private-CA server certificate.
	CAFile string
	// InsecureSkipVerify disables certificate verification entirely.
	InsecureSkipVerify bool
}

// buildTLSConfig returns the client TLS configuration: standard certificate
// verification against the system roots (plus CAFile, if set) for hostname.
func buildTLSConfig(hostname string, opts TLSOptions) (*tls.Config, error) {
	cfg := &tls.Config{
		ServerName:         hostname,
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: opts.InsecureSkipVerify, //nolint:gosec // explicit opt-in (-insecure)
	}
	if opts.CAFile != "" {
		pemData, err := os.ReadFile(opts.CAFile)
		if err != nil {
			return nil, fmt.Errorf("read CA file: %w", err)
		}
		pool, err := x509.SystemCertPool()
		if err != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(pemData) {
			return nil, fmt.Errorf("CA file %s contains no PEM certificates", opts.CAFile)
		}
		cfg.RootCAs = pool
	}
	return cfg, nil
}

// ConnectToServer connects to the server and handles the gRPC connection
func (c *Client) ConnectToServer() error {
	// -s is a bare host name or IP; brackets around an IPv6 literal are optional.
	hostname := strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(c.config.Server.Host), "["), "]")
	serverAddr := net.JoinHostPort(hostname, strconv.Itoa(c.config.Server.Port))

	var opts []grpc.DialOption

	if c.tlsOptions.Plaintext {
		opts = append(opts, grpc.WithTransportCredentials(insecure.NewCredentials()))
	} else {
		tlsConfig, err := buildTLSConfig(hostname, c.tlsOptions)
		if err != nil {
			return fmt.Errorf("failed to build TLS config: %w", err)
		}
		opts = append(opts, grpc.WithTransportCredentials(credentials.NewTLS(tlsConfig)))
	}
	opts = append(opts, grpc.WithDefaultCallOptions(grpc.CallContentSubtype("json")))
	opts = append(opts, grpc.WithKeepaliveParams(keepalive.ClientParameters{
		Time:                10 * time.Second,
		Timeout:             3 * time.Second,
		PermitWithoutStream: true,
	}))

	if c.tlsOptions.Plaintext {
		logger.Infof("Connecting to server at %s (plaintext h2c)", serverAddr)
	} else {
		logger.Infof("Connecting to server at %s", serverAddr)
	}
	conn, err := grpc.Dial(serverAddr, opts...)
	if err != nil {
		return fmt.Errorf("failed to connect to server: %w", err)
	}
	defer conn.Close()

	logger.Infof("Connected to server successfully")
	client := proto.NewAgentServiceClient(conn)

	handshakeCtx := metadata.AppendToOutgoingContext(context.Background(), "token", c.config.Server.Token)
	handshakeReq := &proto.HandshakeRequest{UUID: c.config.Server.UUID, Token: c.config.Server.Token}
	handshakeResp, err := client.Handshake(handshakeCtx, handshakeReq)
	if err != nil {
		return fmt.Errorf("failed to send handshake: %w", err)
	}
	if !handshakeResp.Success {
		return fmt.Errorf("handshake failed: %s", handshakeResp.Message)
	}
	if len(handshakeResp.Config) == 0 {
		return fmt.Errorf("handshake failed: missing runtime config")
	}

	var runtimeConfig config.AgentConfig
	if err := json.Unmarshal(handshakeResp.Config, &runtimeConfig); err != nil {
		return fmt.Errorf("failed to decode runtime config: %w", err)
	}
	// The connection identity (-s/-p/-u/-t) is authoritative and is never taken
	// from the server-pushed config: that config carries the SERVER's own bind
	// address (often unreachable from the agent, e.g. a 0.0.0.0/Docker/proxied
	// bind), and how the agent reaches/authenticates the server must not be
	// remotely mutable. Only the operational config (commands, name, group, log
	// level) is adopted from the server.
	runtimeConfig.Server.Host = c.bootHost
	runtimeConfig.Server.Port = c.bootPort
	runtimeConfig.Server.UUID = c.bootUUID
	runtimeConfig.Server.Token = c.bootToken
	c.config = config.NormalizeAgentConfig(&runtimeConfig, nil)
	plugin.GetManager().SetConfig(c.config)

	logger.Infof("Handshake completed successfully for agent %s (%s)", c.config.Agent.Name, c.config.Server.UUID)
	logger.Infof("Loaded %d allowed commands from server", len(c.config.Commands))

	streamCtx := metadata.AppendToOutgoingContext(context.Background(), "agent-uuid", c.config.Server.UUID, "token", c.config.Server.Token)
	stream, err := client.StreamCommands(streamCtx)
	if err != nil {
		return fmt.Errorf("failed to create stream: %w", err)
	}

	// Background reporters live for the lifetime of this connection; cancelling on
	// return stops them when the stream drops.
	monitorCtx, cancelMonitors := context.WithCancel(context.Background())
	defer cancelMonitors()
	go c.runMetricsReporter(monitorCtx, stream)
	go c.runProbeLoop(monitorCtx, stream)

	for {
		msg, err := stream.Recv()
		if err != nil {
			if err == io.EOF {
				logger.Info("Stream closed by server")
			} else {
				logger.Errorf("Stream error: %v", err)
			}
			break
		}

		switch msg.Type {
		case "execute_command":
			go c.executeCommandGRPC(stream, msg)
		case "stop_command":
			c.stopCommand(msg.CommandID)
		case "probe_config":
			var cfg proto.ProbeConfig
			if err := json.Unmarshal(msg.Data, &cfg); err != nil {
				logger.Warnf("Failed to decode probe config: %v", err)
			} else {
				logger.Infof("Received probe config: %d targets, interval %ds", len(cfg.Targets), cfg.IntervalSec)
				c.setProbeConfig(cfg)
			}
		case "heartbeat":
			// Reply in-stream so the agent→server direction also stays warm
			// through proxies (e.g. Cloudflare) that close idle proxied streams.
			if err := c.streamSend(stream, &proto.CommandMessage{Type: "heartbeat"}); err != nil {
				logger.Debugf("heartbeat reply failed: %v", err)
			}
		case "disconnect":
			logger.Infof("Received disconnect request from server")
			return nil
		case "reload_config":
			logger.Infof("Received runtime config reload request from server")
			return nil
		default:
			logger.Warnf("Unknown message type: %s", msg.Type)
		}
	}

	logger.Infof("Disconnected from server")
	return nil
}

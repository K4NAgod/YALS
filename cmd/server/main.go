package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"YALS/internal/agent"
	"YALS/internal/config"
	"YALS/internal/handler"
	"YALS/internal/logger"
	"YALS/internal/plugin"
	serverstore "YALS/internal/store/server"
	yalstls "YALS/internal/tls"
	"YALS/internal/utils"

	// Register agent plugin metadata so the control API can enumerate plugins and
	// server-side target validation can see each plugin's ignore_target /
	// maximum_queue overrides. Plugins only execute on agents; this import only
	// registers their metadata, it does not run them.
	_ "YALS/internal/plugin/agent"

	"google.golang.org/grpc"
	"google.golang.org/grpc/keepalive"
)

func main() {
	configFile := flag.String("c", "config.yaml", "Path to configuration file")
	webDir := flag.String("w", "./web", "Path to web frontend directory")
	showVersion := flag.Bool("version", false, "Show version information")
	flag.Parse()

	if *showVersion {
		plugins := plugin.GetRegisteredPlugins()
		fmt.Printf("%s Server\n%s\n", utils.GetAppName(), utils.GetVersionInfo(plugins))
		os.Exit(0)
	}

	cfg, err := config.LoadConfig(*configFile)
	if err != nil {
		log.Fatalf("Failed to load configuration: %v", err)
	}

	setupLogging(cfg.Server.LogLevel)

	switch cfg.Server.Password {
	case "":
		logger.Warnf("server.password is empty: the control panel is DISABLED until a password is set in %s", *configFile)
	case "your_password":
		logger.Warnf("server.password is still the sample value from config.yaml — change it before exposing this server")
	default:
		if len(cfg.Server.Password) < 12 {
			logger.Warnf("server.password is short (%d characters); use at least 12", len(cfg.Server.Password))
		}
	}

	store, err := serverstore.NewStore(cfg.Database.Path)
	if err != nil {
		logger.Fatalf("Failed to initialize SQLite store: %v", err)
	}
	defer func() {
		if err := store.Close(); err != nil {
			logger.Warnf("Failed to close SQLite store: %v", err)
		}
	}()

	runtimeSettings, err := store.EnsureRuntimeSettings(cfg.DefaultRuntimeSettings())
	if err != nil {
		logger.Fatalf("Failed to initialize runtime settings: %v", err)
	}

	if _, err := os.Stat(*webDir); os.IsNotExist(err) {
		logger.Warnf("Web directory '%s' does not exist", *webDir)
	} else {
		logger.Infof("Using web directory: %s", *webDir)
	}

	agentManager := agent.NewManager()
	seedStoredAgents(agentManager, store, cfg)

	h := handler.NewHandler(agentManager, store, *runtimeSettings)

	// Load latency-probe targets, wire agent metrics/probe reports to the store,
	// and start the targets hot-reload watcher + retention pruner. targets.yaml
	// lives next to the config file (e.g. /etc/yals/targets.yaml) rather than
	// depending on the process working directory.
	h.InitProbing(filepath.Join(filepath.Dir(*configFile), "targets.yaml"))

	addr := fmt.Sprintf("%s:%d", cfg.Server.Host, cfg.Server.Port)
	grpcServer := newGRPCServer(*runtimeSettings)

	h.RegisterGRPCServer(grpcServer)
	mux := http.NewServeMux()
	h.SetupRoutes(mux, *webDir)
	web := handler.SecurityHeaders(mux)

	server := &http.Server{
		Addr: addr,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.ProtoMajor == 2 && strings.HasPrefix(r.Header.Get("Content-Type"), "application/grpc") {
				grpcServer.ServeHTTP(w, r)
			} else {
				web.ServeHTTP(w, r)
			}
		}),
		// Bound how long a client may take to send headers (slowloris) and how
		// long idle keep-alive connections are held. There is deliberately no
		// Read/WriteTimeout: command output (SSE) and agent gRPC streams are
		// long-lived by design.
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
		// Drop the stdlib's benign "TLS handshake error" lines (see
		// httpErrorLogFilter); they are expected with the built-in self-signed
		// certificate and would otherwise flood the log on every browser hit.
		ErrorLog: log.New(httpErrorLogFilter{}, "", log.Ldate|log.Ltime|log.Lshortfile),
	}

	serve := configureTransport(server, cfg)
	go func() {
		if err := serve(); err != nil && err != http.ErrServerClosed {
			logger.Fatalf("Failed to start server: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop
	logger.Info("Shutting down server...")

	// Agent streams never end on their own, so GracefulStop alone would block
	// forever: give in-flight RPCs a moment, then force the rest closed.
	grpcStopped := make(chan struct{})
	go func() {
		grpcServer.GracefulStop()
		close(grpcStopped)
	}()
	select {
	case <-grpcStopped:
	case <-time.After(3 * time.Second):
		grpcServer.Stop()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := server.Shutdown(ctx); err != nil {
		// Long-lived SSE command streams keep connections busy; close them.
		_ = server.Close()
	}
	logger.Info("Server stopped")
}

// configureTransport prepares server for the configured transport and returns
// the function that starts serving.
//
//   - tls: HTTPS with the built-in self-signed certificate. Agents trust it out
//     of the box (they pin it), so a direct agent↔server link needs no
//     certificate setup.
//   - h2c: plain HTTP/1.1 plus cleartext HTTP/2 with prior knowledge on the same
//     port, so a reverse proxy can terminate TLS and forward the browser traffic
//     as HTTP/1.1 and the agents' gRPC stream as h2c (nginx `grpc_pass grpc://`,
//     Caddy `reverse_proxy h2c://`, ...).
func configureTransport(server *http.Server, cfg *config.Config) func() error {
	if cfg.Server.Transport == config.TransportH2C {
		protocols := new(http.Protocols)
		protocols.SetHTTP1(true)
		protocols.SetUnencryptedHTTP2(true)
		server.Protocols = protocols

		logger.Infof("Starting unified HTTP server (gRPC over h2c + HTTP/1.1) on %s", server.Addr)
		if !isLoopbackHost(cfg.Server.Host) {
			logger.Warnf("server.transport is h2c and %q is not a loopback address: traffic (control password, agent tokens) is unencrypted unless a TLS-terminating proxy is the only thing that can reach this port", cfg.Server.Host)
		}
		if !cfg.Server.TrustProxyHeaders {
			logger.Infof("Behind a reverse proxy, set server.trust_proxy_headers: true so rate limits apply to the real client IP")
		}
		return server.ListenAndServe
	}

	serverCert, err := tls.X509KeyPair(yalstls.BuiltinCertPEM(), yalstls.BuiltinKeyPEM())
	if err != nil {
		logger.Fatalf("Failed to load built-in TLS certificate: %v", err)
	}
	server.TLSConfig = &tls.Config{
		Certificates: []tls.Certificate{serverCert},
		MinVersion:   tls.VersionTLS12,
	}
	logger.Infof("Using built-in TLS certificate (agents trust it directly, or a real cert via a TLS-terminating proxy)")
	logger.Warnf("Browsers will warn on the self-signed certificate; use a TLS-terminating proxy (optionally with server.transport: h2c) for a trusted web UI")
	logger.Infof("Starting unified HTTPS server (gRPC + HTTP) on %s", server.Addr)
	// Empty cert/key paths make ListenAndServeTLS use TLSConfig.Certificates.
	return func() error { return server.ListenAndServeTLS("", "") }
}

// isLoopbackHost reports whether a bind host only accepts local connections.
func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

// httpErrorLogFilter is the writer behind the HTTPS server's ErrorLog. It drops
// the stdlib's benign "TLS handshake error" lines — emitted whenever a client
// rejects the built-in self-signed certificate (every browser does, since it is
// untrusted by design) or a port scanner opens and immediately drops the
// connection. These are expected noise, not actionable faults. Every other line
// is forwarded to stdout unchanged, matching the rest of the server's logging.
type httpErrorLogFilter struct{}

func (httpErrorLogFilter) Write(p []byte) (int, error) {
	if bytes.Contains(p, []byte("http: TLS handshake error")) {
		return len(p), nil
	}
	return os.Stdout.Write(p)
}

func newGRPCServer(settings config.RuntimeSettings) *grpc.Server {
	config.NormalizeRuntimeSettings(&settings)
	return grpc.NewServer(
		grpc.KeepaliveParams(keepalive.ServerParameters{
			Time:    time.Duration(settings.GRPC.PingInterval) * time.Second,
			Timeout: time.Duration(settings.GRPC.PongWait) * time.Second,
		}),
		grpc.KeepaliveEnforcementPolicy(keepalive.EnforcementPolicy{
			MinTime:             5 * time.Second,
			PermitWithoutStream: true,
		}),
	)
}

func setupLogging(level string) {
	logger.SetGlobalLevelFromString(level)
	logger.Debugf("Logging level set to: %s", level)
	log.SetOutput(os.Stdout)
	log.SetFlags(log.Ldate | log.Ltime | log.Lshortfile)
}

func seedStoredAgents(agentManager *agent.Manager, store *serverstore.Store, cfg *config.Config) {
	records, err := store.ListAgents()
	if err != nil {
		logger.Warnf("Failed to preload stored agents: %v", err)
		return
	}

	for _, record := range records {
		runtimeConfig := serverstore.BuildRuntimeConfig(cfg.Server.Host, cfg.Server.Port, record, cfg.Server.LogLevel)
		agentManager.RegisterAgent(agent.AgentRegistration{
			UUID:     record.UUID,
			Name:     record.Name,
			Group:    record.Group,
			Details:  record.Details,
			Commands: runtimeConfig.GetAvailableCommands(),
		}, nil)
	}

	logger.Infof("Preloaded %d stored agent definitions", len(records))
}

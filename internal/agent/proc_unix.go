//go:build !windows

package agent

import (
	"os/exec"
	"syscall"
)

// configureProcess starts the command in its own process group so that a stop
// (or cleanup) can terminate everything it spawned — e.g. the children of a
// "bash -c 'a | b'" template — not just the top-level process.
func configureProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

// killProcessTree kills the command's whole process group.
func killProcessTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); err != nil {
		_ = cmd.Process.Kill()
	}
}

// shellCommand runs a template that needs shell syntax.
func shellCommand(fullCommand string) *exec.Cmd {
	shell := "/bin/sh"
	if path, err := exec.LookPath("bash"); err == nil {
		shell = path
	}
	return exec.Command(shell, "-c", fullCommand)
}

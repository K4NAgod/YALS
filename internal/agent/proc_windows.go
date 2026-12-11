//go:build windows

package agent

import "os/exec"

func configureProcess(cmd *exec.Cmd) {}

// killProcessTree kills the command. Windows has no process groups in the POSIX
// sense; templates on Windows agents are expected to be single executables.
func killProcessTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = cmd.Process.Kill()
}

// shellCommand runs a template that needs shell syntax.
func shellCommand(fullCommand string) *exec.Cmd {
	return exec.Command("cmd", "/C", fullCommand)
}

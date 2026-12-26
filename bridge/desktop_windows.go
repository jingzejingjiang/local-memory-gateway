package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

func init() {
	configureDesktop = windowsDesktop
}

// Only an explicit desktop invocation can launch the installed supervisor.
// Do not resolve executables from a client project or pass its tokens to Node.
func windowsDesktop(node, supervisor string) (func(error) bool, error) {
	if !filepath.IsAbs(node) || !filepath.IsAbs(supervisor) ||
		!strings.EqualFold(filepath.Base(node), "node.exe") ||
		filepath.Base(supervisor) != "shared-server-supervisor.mjs" {
		return nil, unavailable
	}
	for _, p := range []string{node, supervisor} {
		if fi, err := os.Stat(p); err != nil || !fi.Mode().IsRegular() {
			return nil, unavailable
		}
	}
	home := filepath.Dir(supervisor)
	if err := os.Setenv("MEMORY_HOME", home); err != nil {
		return nil, err
	}
	return func(cause error) bool {
		const connectionRefused = syscall.Errno(10061)
		if !errors.Is(cause, connectionRefused) {
			return false
		}
		cmd := exec.Command(node, supervisor)
		cmd.Dir = home
		for _, key := range []string{"PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC", "WINDIR", "SYSTEMDRIVE", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "HOMEDRIVE", "HOMEPATH", "MEMORY_HOME", "MEMORY_SHARED_PORT"} {
			if v, ok := os.LookupEnv(key); ok {
				cmd.Env = append(cmd.Env, key+"="+v)
			}
		}
		const detachedProcess = 0x00000008
		cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: detachedProcess | syscall.CREATE_NEW_PROCESS_GROUP, HideWindow: true}
		if cmd.Start() != nil {
			return false
		}
		_ = cmd.Process.Release()
		return true
	}, nil
}

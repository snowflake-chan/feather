package main

import "testing"

func TestSurface(t *testing.T) {
	for _, cmd := range []string{"seal", "unseal", "build", "unpack", "init"} {
		if _, err := parse([]string{cmd, "abc"}); err == nil {
			t.Errorf("unexpected command %s", cmd)
		}
	}
	for _, cmd := range []string{"load", "maps", "inspect", "create", "up", "run", "start", "stop", "restart", "ps", "logs", "eval", "rm", "rmi"} {
		if _, err := parse([]string{cmd}); err != nil {
			t.Errorf("expected command %s: %v", cmd, err)
		}
	}
}

package feather

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// Exercise the production TypeScript API with a private socket and data root.
func TestDaemon(t *testing.T) {
	if os.Getenv("FEATHER_TEST_DAEMON") != "1" {
		t.Skip("run pnpm test:go after building featherd")
	}
	root := t.TempDir()
	socket := filepath.Join(root, "d")
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "../bin/featherd", "--socket", socket, "--data-root", root, "--port", "0", "--enable-eval")
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		cmd.Process.Signal(os.Interrupt)
		if err := cmd.Wait(); err != nil {
			t.Error(err)
		}
	}()
	c := New(socket)
	defer c.Close()
	for i := 0; i < 100; i++ {
		if _, err := os.Stat(socket); err == nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	check(c.CheckVersion(ctx))
	f, err := os.Open("../test-fixtures/roundtrip.fmap")
	check(err)
	defer f.Close()
	loaded, err := c.Load(ctx, f, ImportOptions{})
	check(err)
	if len(loaded.Maps) != 1 || loaded.Maps[0].ID != "dummy" {
		t.Fatal(loaded)
	}
	m, err := c.Map(ctx, "dummy")
	check(err)
	opts := CreateOptions{ID: "one", MapID: m.ID, RestartPolicy: "on-failure"}
	i, err := c.Create(ctx, opts)
	check(err)
	if i.RestartPolicy != opts.RestartPolicy || i.State != "stopped" || i.MapContentHash == "" || i.MapContentHash != m.ContentHash {
		t.Fatal(i)
	}
	_, err = c.Create(ctx, opts)
	var api *Error
	if !errors.As(err, &api) || api.Status != 409 || api.Code != "INSTANCE_CONFLICT" {
		t.Fatal(err)
	}
	op, err := c.Start(ctx, i.ID)
	check(err)
	if op.State != "done" {
		t.Fatal(op)
	}
	v, err := c.Eval(ctx, i.ID, "40+2")
	check(err)
	if v != "42" {
		t.Fatal(v)
	}
	list, err := c.Instances(ctx)
	check(err)
	if len(list) != 1 || list[0].WorkerID == "" || list[0].URL == "" {
		t.Fatal(list)
	}
	_, err = c.Restart(ctx, i.ID)
	check(err)
	next, err := c.Inspect(ctx, i.ID)
	check(err)
	if next.WorkerID == "" || next.WorkerID == list[0].WorkerID {
		t.Fatal(next)
	}
	_, err = c.Stop(ctx, i.ID)
	check(err)
	check(c.Remove(ctx, i.ID, false))
	check(c.RemoveMap(ctx, m.ID, false))
}

package feather

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"testing"
	"time"
)

func TestClient(t *testing.T) {
	path := t.TempDir() + "/d"
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	srv := http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/version":
			fmt.Fprint(w, `{"apiVersion":"v1"}`)
		case "/v1/instances":
			fmt.Fprint(w, `[{"id":"one","mapId":"blue","workerId":"w"}]`)
		case "/v1/instances/one/logs":
			w.WriteHeader(200)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		default:
			w.WriteHeader(404)
			fmt.Fprint(w, `{"code":"INSTANCE_NOT_FOUND","message":"missing instance"}`)
		}
	})}
	go srv.Serve(l)
	defer srv.Close()
	c := New(path)
	defer c.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := c.CheckVersion(ctx); err != nil {
		t.Fatal(err)
	}
	list, err := c.Instances(ctx)
	if err != nil || len(list) != 1 || list[0].MapID != "blue" || list[0].WorkerID != "w" {
		t.Fatal(list, err)
	}
	_, err = c.Inspect(ctx, "missing")
	var e *Error
	if !errors.As(err, &e) || e.Code != "INSTANCE_NOT_FOUND" || e.Status != 404 {
		t.Fatal(err)
	}
	stream, err := c.Logs(ctx, "one", true)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	cancel()
	if _, err = stream.Read(make([]byte, 1)); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

// Package feather manages local Feather instances over the v1 Unix socket API.
package feather

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

type Client struct{ http *http.Client }
type Error struct {
	Code, Message string
	Status        int
}

func (e *Error) Error() string { return e.Message }

func New(socket string) *Client {
	d := net.Dialer{Timeout: 5 * time.Second}
	return &Client{&http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return d.DialContext(ctx, "unix", socket) }}}}
}

func (c *Client) Close() { c.http.CloseIdleConnections() }

// Stream returns a response body owned by the caller. Cancel ctx to interrupt a follow request.
func (c *Client) Stream(ctx context.Context, method, path string, body io.Reader, contentType string) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, method, "http://unix"+path, body)
	if err != nil {
		return nil, err
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		return res.Body, nil
	}
	defer res.Body.Close()
	e := Error{Status: res.StatusCode, Code: "HTTP_ERROR", Message: res.Status}
	_ = json.NewDecoder(res.Body).Decode(&e)
	return nil, &e
}
func (c *Client) Request(ctx context.Context, method, path string, body io.Reader, contentType string) ([]byte, error) {
	r, err := c.Stream(ctx, method, path, body, contentType)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	return io.ReadAll(r)
}
func (c *Client) JSON(ctx context.Context, method, path string, body any) ([]byte, error) {
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		r = bytes.NewReader(b)
	}
	return c.Request(ctx, method, path, r, "application/json")
}

type Instance struct {
	ID, MapID, MapContentHash, WorkerID, State, URL, Volume, Error, RestartPolicy string
	Port                                                                          int
}
type Operation struct{ ID, State, Error string }
type CreateOptions struct {
	MapID         string `json:"mapId"`
	ID            string `json:"id,omitempty"`
	Volume        string `json:"volume,omitempty"`
	RestartPolicy string `json:"restartPolicy,omitempty"`
}

func decode[T any](data json.RawMessage, err error) (v T, e error) {
	if err != nil {
		return v, err
	}
	err = json.Unmarshal(data, &v)
	return v, err
}

func call[T any](c *Client, ctx context.Context, method, path string, body any) (v T, err error) {
	data, err := c.JSON(ctx, method, "/v1/"+path, body)
	if err == nil {
		err = json.Unmarshal(data, &v)
	}
	return
}
func (c *Client) CheckVersion(ctx context.Context) error {
	v, err := call[struct{ APIVersion string }](c, ctx, "GET", "version", nil)
	if err != nil {
		return err
	}
	if v.APIVersion != "v1" && v.APIVersion != "1" {
		return fmt.Errorf("unsupported Feather API %q", v.APIVersion)
	}
	return nil
}
func (c *Client) Instances(ctx context.Context) ([]Instance, error) {
	return decode[[]Instance](c.InstancesRaw(ctx))
}

// InstancesRaw preserves additional fields for JSON output.
func (c *Client) InstancesRaw(ctx context.Context) (json.RawMessage, error) {
	return c.JSON(ctx, "GET", "/v1/instances", nil)
}
func (c *Client) Create(ctx context.Context, o CreateOptions) (Instance, error) {
	return call[Instance](c, ctx, "POST", "instances", o)
}
func (c *Client) Inspect(ctx context.Context, id string) (Instance, error) {
	return decode[Instance](c.InspectRaw(ctx, id))
}

// InspectRaw preserves additional fields for JSON output.
func (c *Client) InspectRaw(ctx context.Context, id string) (json.RawMessage, error) {
	return c.JSON(ctx, "GET", "/v1/instances/"+url.PathEscape(id), nil)
}
func (c *Client) Start(ctx context.Context, id string) (Operation, error) {
	return call[Operation](c, ctx, "POST", "instances/"+url.PathEscape(id)+"/start", nil)
}

// StopOptions applies to both stop and restart. Nil uses the daemon default.
type StopOptions struct{ TimeoutSeconds *int }

func (c *Client) Stop(ctx context.Context, id string) (Operation, error) {
	return c.StopWithOptions(ctx, id, StopOptions{})
}
func (c *Client) Restart(ctx context.Context, id string) (Operation, error) {
	return c.RestartWithOptions(ctx, id, StopOptions{})
}
func (c *Client) StopWithOptions(ctx context.Context, id string, opts StopOptions) (Operation, error) {
	return c.action(ctx, id, "stop", opts)
}
func (c *Client) RestartWithOptions(ctx context.Context, id string, opts StopOptions) (Operation, error) {
	return c.action(ctx, id, "restart", opts)
}
func (c *Client) action(ctx context.Context, id, action string, opts StopOptions) (Operation, error) {
	path := "instances/" + url.PathEscape(id) + "/" + action
	if t := opts.TimeoutSeconds; t != nil {
		if *t < 0 || *t > 2147483 {
			return Operation{}, fmt.Errorf("timeout outside timer range")
		}
		path += "?timeout=" + strconv.Itoa(*t)
	}
	return call[Operation](c, ctx, "POST", path, nil)
}

type LogOptions struct {
	Follow bool
	Tail   int
}

func (c *Client) Logs(ctx context.Context, id string, follow bool) (io.ReadCloser, error) {
	return c.LogsWithOptions(ctx, id, LogOptions{Follow: follow})
}
func (c *Client) LogsWithOptions(ctx context.Context, id string, opts LogOptions) (io.ReadCloser, error) {
	path := "/v1/instances/" + url.PathEscape(id) + "/logs"
	q := url.Values{}
	if opts.Follow {
		q.Set("follow", "1")
	}
	if opts.Tail > 0 {
		q.Set("tail", strconv.Itoa(opts.Tail))
	}
	if len(q) > 0 {
		path += "?" + q.Encode()
	}
	return c.Stream(ctx, "GET", path, nil, "")
}

type Map struct {
	ID, Name, Version, ContentHash string
	Size                           int64
	InstanceCount                  int
}

type Stats struct {
	Tick, Players, FrameSkip, PeakWriteBytes int64
	TickRate, TickDuration, TickP95, TickP99 float64
	WorkerID                                 string
}

type ImportOptions struct{ Replace, PurgeData, Recreate bool }
type ImportResult struct{ Maps []struct{ ID, State string } }

func (c *Client) Load(ctx context.Context, archive io.Reader, opts ImportOptions) (result ImportResult, err error) {
	return decode[ImportResult](c.LoadRaw(ctx, archive, opts))
}
func (c *Client) LoadRaw(ctx context.Context, archive io.Reader, opts ImportOptions) (json.RawMessage, error) {
	q := url.Values{}
	if opts.Replace {
		q.Set("replace", "1")
	}
	if opts.PurgeData {
		q.Set("purge", "1")
	}
	if opts.Recreate {
		q.Set("recreate", "1")
	}
	return c.Request(ctx, "POST", "/v1/maps/import?"+q.Encode(), archive, "application/gzip")
}
func (c *Client) Maps(ctx context.Context) ([]Map, error) {
	return decode[[]Map](c.MapsRaw(ctx))
}

// MapsRaw preserves additional fields for JSON output.
func (c *Client) MapsRaw(ctx context.Context) (json.RawMessage, error) {
	return c.JSON(ctx, "GET", "/v1/maps", nil)
}
func (c *Client) Map(ctx context.Context, id string) (Map, error) {
	return decode[Map](c.MapRaw(ctx, id))
}

// MapRaw preserves additional fields for JSON output.
func (c *Client) MapRaw(ctx context.Context, id string) (json.RawMessage, error) {
	return c.JSON(ctx, "GET", "/v1/maps/"+url.PathEscape(id), nil)
}
func (c *Client) Stats(ctx context.Context, id string) (Stats, error) {
	return call[Stats](c, ctx, "GET", "instances/"+url.PathEscape(id)+"/stats", nil)
}
func (c *Client) Remove(ctx context.Context, id string, force bool) error {
	return c.remove(ctx, "instances", id, force)
}
func (c *Client) RemoveMap(ctx context.Context, id string, force bool) error {
	return c.remove(ctx, "maps", id, force)
}
func (c *Client) remove(ctx context.Context, kind, id string, force bool) error {
	path := "/v1/" + kind + "/" + url.PathEscape(id)
	if force {
		path += "?force=1"
	}
	_, err := c.JSON(ctx, "DELETE", path, nil)
	return err
}
func (c *Client) Eval(ctx context.Context, id, command string) (string, error) {
	v, err := call[struct{ Result string }](c, ctx, "POST", "instances/"+url.PathEscape(id)+"/eval", map[string]string{"command": command})
	return v.Result, err
}

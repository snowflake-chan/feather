package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	sdk "feather/sdk"
	"fmt"
	"net"

	"os"
	// "os/exec" // Restore with workspace builds.
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"
)

var version = "dev"

type cliError struct {
	code string
	msg  string
	exit int
}

func (e *cliError) Error() string { return e.msg }

func usageError(msg string) error         { return &cliError{"USAGE", msg, 2} }
func runtimeError(code, msg string) error { return &cliError{code, msg, 1} }

type parsed struct {
	command     string
	positionals []string
	rest        []string
	values      map[string]string
	flags       map[string]bool
	socket      string
	json        bool
}

var commands = map[string]bool{
	"load": true, "create": true, "up": true, "run": true, "rmi": true,
	"stop": true, "start": true, "restart": true, "ps": true, "maps": true, "inspect": true, "logs": true, "eval": true, "rm": true,
}

var valueOptions = map[string]map[string]bool{

	"stop":    {"--timeout": true},
	"restart": {"--timeout": true},
	"logs":    {"--tail": true},
	"create":  {"--name": true, "--replicas": true, "--scale": true},
	"run":     {"--name": true, "--replicas": true},
	"up":      {"--name": true, "--scale": true, "--replicas": true},
}
var flagOptions = map[string]map[string]bool{

	"load": {"--replace": true, "--purge-data": true},
	"logs": {"-f": true, "--follow": true, "--raw": true},
	"rm":   {"--force": true},
	"rmi":  {"--force": true},
	"up":   {"--recreate": true},
}

func parse(argv []string) (*parsed, error) {
	p := &parsed{values: map[string]string{}, flags: map[string]bool{}}
	separator := false
	for i := 0; i < len(argv); i++ {
		token := argv[i]
		if separator {
			p.rest = append(p.rest, token)
			continue
		}
		if token == "--" {
			separator = true
			continue
		}
		if token == "--json" {
			p.json = true
			continue
		}
		if token == "--no-headers" || token == "--wide" || token == "--quiet" || token == "--verbose" {
			p.flags[token] = true
			continue
		}
		if token == "--socket" {
			if i+1 >= len(argv) {
				return nil, usageError("missing value for --socket")
			}
			i++
			p.socket = argv[i]
			continue
		}
		if token == "--help" || token == "-h" || token == "--version" {
			p.flags[token] = true
			continue
		}
		if p.command == "" {
			if !commands[token] {
				return nil, usageError("unknown command: " + token)
			}
			p.command = token
			continue
		}
		if strings.HasPrefix(token, "-") {
			if token == "-C" || token == "--workspace" {
				return nil, usageError("--workspace / -C was removed; pass an archive or a loaded map ID")
			}
			if valueOptions[p.command][token] {
				if i+1 >= len(argv) {
					return nil, usageError("missing value for " + token)
				}
				i++
				p.values[token] = argv[i]
				continue
			}
			if flagOptions[p.command][token] {
				p.flags[token] = true
				continue
			}
			return nil, usageError("unknown option for " + p.command + ": " + token)
		}
		p.positionals = append(p.positionals, token)
	}
	if p.command == "" {
		return nil, usageError("missing command")
	}
	return p, nil
}

func socketPath(explicit string) string {
	if explicit != "" {
		return explicit
	}
	if value := os.Getenv("FEATHER_SOCKET"); value != "" {
		return value
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".feather", "daemon.sock")
}

type client struct{ *sdk.Client }

func newClient(socket string) *client { return &client{sdk.New(socket)} }
func cliErr(err error) error {
	if err == nil {
		return nil
	}
	var api *sdk.Error
	if errors.As(err, &api) {
		return runtimeError(api.Code, api.Message)
	}
	var op *net.OpError
	if errors.As(err, &op) {
		return runtimeError("DAEMON_NOT_RUNNING", err.Error())
	}
	return err
}
func sdkResult[T any](v T, err error) (T, error) { return v, cliErr(err) }
func printJSON(command string, value any) {
	data, _ := json.Marshal(map[string]any{"ok": true, "command": command, "data": value})
	fmt.Println(string(data))
}

func errorHint(code string) string {
	switch code {
	case "DAEMON_NOT_RUNNING":
		return "start it with: featherd --data-root ~/.feather --socket <socket>"
	case "MAP_NOT_FOUND":
		return "run `feather maps`"
	case "INSTANCE_NOT_FOUND":
		return "run `feather ps`"
	case "USAGE":
		return "use --help"

	case "MAP_CONFLICT", "INSTANCE_CONFLICT":
		return "use `feather ps` to inspect existing instances"
	}
	return ""
}

func errorCode(err error) (string, string) {
	var ce *cliError
	if errors.As(err, &ce) {
		return ce.code, ce.msg
	}
	return "INTERNAL", err.Error()
}

func printErrorJSON(command string, err error) {
	code, message := errorCode(err)
	body := map[string]any{"ok": false, "error": map[string]any{"code": code, "message": message}}
	if hint := errorHint(code); hint != "" {
		body["error"].(map[string]any)["hint"] = hint
	}
	if command != "" {
		body["command"] = command
	}
	data, _ := json.Marshal(body)
	fmt.Println(string(data))
}

func printHumanError(err error) {
	code, message := errorCode(err)
	fmt.Fprintf(os.Stderr, "error: %s\n  code: %s\n", message, code)
	if hint := errorHint(code); hint != "" {
		fmt.Fprintf(os.Stderr, "  hint: %s\n", hint)
	}
}

func writeTable(headers []string, rows [][]string, noHeaders bool) {
	if len(rows) == 0 {
		return
	}
	w := tabwriter.NewWriter(os.Stdout, 0, 0, 2, ' ', 0)
	if !noHeaders {
		fmt.Fprintln(w, strings.Join(headers, "\t"))
	}
	for _, row := range rows {
		fmt.Fprintln(w, strings.Join(row, "\t"))
	}
	w.Flush()
}

/* TODO: Restore workspace builds after the schema revision.
func featherdBin() string {
	bin := os.Getenv("FEATHERD_BIN")
	if bin == "" {
		if exe, err := os.Executable(); err == nil {
			sibling := filepath.Join(filepath.Dir(exe), "featherd")
			if info, err := os.Stat(sibling); err == nil && info.Mode().IsRegular() {
				return sibling
			}
		}
		bin = "featherd"
	}
	return bin
}

func runFeatherdToStderr(args []string) error {
	cmd := exec.Command(featherdBin(), args...)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stderr
	cmd.Stderr = os.Stderr
	return cmd.Run()
}
*/

func run(p *parsed) error {
	socket := socketPath(p.socket)
	c := newClient(socket)
	defer c.Close()
	switch p.command {
	case "ps":
		data, err := sdkResult(c.InstancesRaw(context.Background()))
		if err != nil {
			return err
		}
		var maps []map[string]any
		if err := json.Unmarshal(data, &maps); err != nil {
			return err
		}
		if p.json {
			printJSON("ps", maps)
			return nil
		}
		if len(maps) == 0 {
			fmt.Println("no instances")
			return nil
		}
		if p.flags["--quiet"] {
			for _, m := range maps {
				fmt.Println(m["id"])
			}
			return nil
		}
		rows := [][]string{}
		for _, m := range maps {
			port := "-"
			if v, ok := m["port"]; ok && v != nil {
				port = fmt.Sprint(v)
			}
			worker := "-"
			if v, ok := m["workerId"]; ok && v != nil {
				worker = fmt.Sprint(v)
			}
			volume := fmt.Sprint(m["volume"])
			if volume == "<nil>" || volume == "" {
				volume = fmt.Sprint(m["id"])
			}
			row := []string{fmt.Sprint(m["id"]), fmt.Sprint(m["mapId"]), fmt.Sprint(m["state"]), port, worker, volume}
			if p.flags["--wide"] {
				row = append(row, fmt.Sprint(m["url"]))
			}
			rows = append(rows, row)
		}
		headers := []string{"INSTANCE", "MAP", "STATE", "PORT", "WORKER", "VOLUME"}
		if p.flags["--wide"] {
			headers = append(headers, "URL")
		}
		writeTable(headers, rows, p.flags["--no-headers"])
		return nil
	case "maps":
		data, err := sdkResult(c.MapsRaw(context.Background()))
		if err != nil {
			return err
		}
		var maps []map[string]any
		if err := json.Unmarshal(data, &maps); err != nil {
			return err
		}
		if p.json {
			printJSON("maps", maps)
			return nil
		}
		if len(maps) == 0 {
			fmt.Println("no maps")
			return nil
		}
		if p.flags["--quiet"] {
			for _, m := range maps {
				fmt.Println(m["id"])
			}
			return nil
		}
		rows := [][]string{}
		for _, m := range maps {
			row := []string{fmt.Sprint(m["id"]), fmt.Sprint(m["version"]), fmt.Sprint(m["contentHash"]), fmt.Sprint(m["size"]), fmt.Sprint(m["instanceCount"])}
			if p.flags["--wide"] {
				row = append(row, fmt.Sprint(m["installedAt"]))
			}
			rows = append(rows, row)
		}
		headers := []string{"ID", "VERSION", "HASH", "SIZE", "INSTANCES"}
		if p.flags["--wide"] {
			headers = append(headers, "INSTALLED")
		}
		writeTable(headers, rows, p.flags["--no-headers"])
		return nil
	case "inspect":
		if len(p.positionals) == 0 {
			return usageError("inspect requires a map id")
		}
		data, err := sdkResult(c.MapRaw(context.Background(), p.positionals[0]))
		if err != nil {
			return err
		}
		if p.json {
			printJSON("inspect", json.RawMessage(data))
			return nil
		}
		var m map[string]any
		if err := json.Unmarshal(data, &m); err != nil {
			return err
		}
		defaults, _ := m["defaults"].(map[string]any)
		limits, _ := defaults["limits"].(map[string]any)
		w := tabwriter.NewWriter(os.Stdout, 0, 0, 2, ' ', 0)
		fmt.Fprintf(w, "id\t%v\n", m["id"])
		fmt.Fprintf(w, "name\t%v\n", m["name"])
		fmt.Fprintf(w, "version\t%v\n", m["version"])
		fmt.Fprintf(w, "content\t%v\n", m["contentHash"])
		fmt.Fprintf(w, "size\t%v\n", m["size"])
		fmt.Fprintf(w, "installed\t%v\n", m["installedAt"])
		fmt.Fprintf(w, "defaults\tport=%v volume=%v players=%v memoryMb=%v\n", defaults["port"], defaults["volume"], limits["players"], limits["memoryMb"])
		fmt.Fprintf(w, "instances\t%v\n", m["instanceCount"])
		if labels, ok := m["labels"].(map[string]any); ok {
			parts := []string{}
			for _, key := range []string{"version", "source"} {
				if value, ok := labels[key]; ok {
					parts = append(parts, fmt.Sprintf("%s=%v", key, value))
				}
			}
			if len(parts) > 0 {
				fmt.Fprintf(w, "labels\t%s\n", strings.Join(parts, " "))
			}
		}
		w.Flush()
		return nil

	case "load":
		archive := ""
		if len(p.positionals) > 0 {
			archive = p.positionals[0]
		} else {
			found, err := findArchiveInCwd(".fmap", ".boxplay")
			if err != nil {
				return err
			}
			archive = found
		}
		f, err := os.Open(archive)
		if err != nil {
			return err
		}
		defer f.Close()
		data, err := sdkResult(c.LoadRaw(context.Background(), f, sdk.ImportOptions{Replace: p.flags["--replace"], PurgeData: p.flags["--purge-data"]}))
		if err != nil {
			return err
		}
		if p.json {
			printJSON(p.command, json.RawMessage(data))
			return nil
		}
		var imported struct {
			Maps []struct {
				ID string `json:"id"`
			} `json:"maps"`
		}
		if err := json.Unmarshal(data, &imported); err != nil {
			return err
		}
		if !p.flags["--quiet"] {
			for _, m := range imported.Maps {
				fmt.Printf("loaded  %s\n", m.ID)
			}
		}
		return nil
	case "logs":
		if len(p.positionals) == 0 {
			return usageError("logs requires a map id")
		}
		opts := sdk.LogOptions{Follow: p.flags["-f"] || p.flags["--follow"]}
		if value, ok := p.values["--tail"]; ok {
			n, err := strconv.Atoi(value)
			if err != nil || n < 0 {
				return usageError("--tail requires a non-negative integer")
			}
			opts.Tail = n
		}
		body, err := c.LogsWithOptions(context.Background(), p.positionals[0], opts)
		if err != nil {
			return cliErr(err)
		}
		defer body.Close()
		scanner := bufio.NewScanner(body)
		scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
		for scanner.Scan() {
			line := scanner.Text()
			if p.json {
				fmt.Println(line)
				continue
			}
			var entry struct {
				Time, Level, Source, Stream, Message, InstanceId string
			}
			if json.Unmarshal([]byte(line), &entry) == nil && entry.Message != "" {
				if p.flags["--raw"] {
					fmt.Println(entry.Message)
				} else {
					stamp := entry.Time
					if t, err := time.Parse(time.RFC3339Nano, entry.Time); err == nil {
						stamp = t.Local().Format("15:04:05")
					}
					level := entry.Level
					if level == "" {
						level = "info"
					}
					source := entry.Source
					if source == "" {
						source = entry.Stream
					}
					if source == "" {
						source = "process"
					}
					instance := entry.InstanceId
					if instance == "" {
						instance = "-"
					}
					fmt.Printf("%s %-5s %-7s %-12s %s\n", stamp, strings.ToUpper(level), source, instance, entry.Message)
				}
			} else {
				fmt.Println(line)
			}
		}
		return scanner.Err()
	case "eval":
		if len(p.positionals) == 0 {
			return usageError("eval requires an instance id")
		}
		code := strings.Join(p.rest, " ")
		if code == "" {
			code = strings.Join(p.positionals[1:], " ")
		}
		result, err := c.Eval(context.Background(), p.positionals[0], code)
		if err != nil {
			return cliErr(err)
		}
		if p.json {
			printJSON(p.command, map[string]string{"result": result})
		} else {
			fmt.Println(result)
		}
		return nil
	case "up":
		return runDeploy(c, p)
	case "create":
		return runCreate(c, p)
	case "run":
		return runUp(c, p)
	case "start", "stop", "restart", "rm":
		return runMapAction(c, p)

	case "rmi":
		if len(p.positionals) == 0 {
			return usageError("rmi requires a map id")
		}
		if err := c.RemoveMap(context.Background(), p.positionals[0], p.flags["--force"]); err != nil {
			return cliErr(err)
		}
		if p.json {
			printJSON("rmi", map[string]string{"id": p.positionals[0]})
			return nil
		}
		fmt.Println("removed\t" + p.positionals[0])
		return nil
	}
	return usageError("unknown command: " + p.command)
}

/* TODO: Restore workspace builds after the schema revision.
func buildWorkspaceForUp(workspace string) (string, func(), error) {
	tmp, err := os.CreateTemp("", "feather-up-*.fmap")
	if err != nil {
		return "", nil, err
	}
	tmpPath := tmp.Name()
	tmp.Close()
	os.Remove(tmpPath)
	if err := runFeatherdToStderr([]string{"_build", workspace, "--output", tmpPath}); err != nil {
		os.Remove(tmpPath)
		return "", nil, runtimeError("BUILD_FAILED", "featherd build failed")
	}
	return tmpPath, func() { os.Remove(tmpPath) }, nil
}
*/

func resolveUpInput(input string) (archive string, mapID string, cleanup func(), err error) {
	if input == "" {
		return "", "", nil, usageError("up requires an archive or a loaded map ID")
	}
	if info, statErr := os.Stat(input); statErr == nil {
		if info.IsDir() {
			// TODO: Restore after the workspace schema revision.
			// if _, err := os.Stat(filepath.Join(input, "feather.toml")); err == nil {
			// 	archive, cleanup, err = buildWorkspaceForUp(input)
			// 	return archive, "", cleanup, err
			// }
			return "", "", nil, usageError("workspace builds are temporarily disabled; pass an archive or a loaded map ID")
		}
		return input, "", func() {}, nil
	}
	return "", input, func() {}, nil
}

func importUpArchive(c *client, archive string) (string, error) {
	f, err := os.Open(archive)
	if err != nil {
		return "", err
	}
	defer f.Close()
	imported, err := c.Load(context.Background(), f, sdk.ImportOptions{Replace: true, Recreate: true})
	if err != nil {
		return "", cliErr(err)
	}
	if len(imported.Maps) == 0 {
		return "", runtimeError("ARCHIVE_INVALID", "archive has no maps")
	}
	return imported.Maps[0].ID, nil
}

func runDeploy(c *client, p *parsed) error {
	input := ""
	if len(p.positionals) > 0 {
		input = p.positionals[0]
	}
	archive, mapID, cleanup, err := resolveUpInput(input)
	if err != nil {
		return err
	}
	defer cleanup()
	if archive != "" {
		mapID, err = importUpArchive(c, archive)
		if err != nil {
			return err
		}
	}
	if mapID == "" {
		return usageError("up could not determine a map")
	}
	scale := 1
	if value := p.values["--scale"]; value != "" {
		n, err := strconv.Atoi(value)
		if err != nil || n < 1 {
			return usageError("--scale must be >= 1")
		}
		scale = n
	} else if value := p.values["--replicas"]; value != "" {
		n, err := strconv.Atoi(value)
		if err != nil || n < 1 {
			return usageError("--replicas must be >= 1")
		}
		scale = n
	}
	baseName := p.values["--name"]
	ctx := context.Background()
	def, err := c.Map(ctx, mapID)
	if err != nil {
		return cliErr(err)
	}
	hash := def.ContentHash
	names := []string{}
	if scale == 1 {
		name := baseName
		if name == "" {
			name = mapID
		}
		names = append(names, name)
	} else {
		base := baseName
		if base == "" {
			base = mapID
		}
		for i := 1; i <= scale; i++ {
			names = append(names, fmt.Sprintf("%s-%d", base, i))
		}
	}
	for _, name := range names {
		inst, err := sdkResult(c.Inspect(ctx, name))
		if err == nil {
			needsRecreate := p.flags["--recreate"] || inst.MapContentHash != hash || inst.MapID != mapID
			if needsRecreate {
				if _, err := c.Stop(ctx, name); err != nil {
					return cliErr(err)
				}
				if err := c.Remove(ctx, name, false); err != nil {
					return cliErr(err)
				}
			} else {
				if _, err := sdkResult(c.Start(context.Background(), name)); err != nil {
					return err
				}
				continue
			}
		} else {
			var ce *cliError
			if !errors.As(err, &ce) || (ce.code != "MAP_NOT_FOUND" && ce.code != "INSTANCE_NOT_FOUND") {
				return err
			}
		}
		if _, err := sdkResult(c.Create(context.Background(), sdk.CreateOptions{MapID: mapID, ID: name})); err != nil {
			return err
		}
		if _, err := sdkResult(c.Start(context.Background(), name)); err != nil {
			return err
		}
	}
	targets, err := fetchInstances(c, names)
	if err != nil {
		return err
	}
	if p.json {
		printJSON("up", targets)
		return nil
	}
	if !p.flags["--quiet"] {
		for _, m := range targets {
			fmt.Printf("started  %v  map=%v  state=%v  url=%v\n", m["id"], m["mapId"], m["state"], m["url"])
		}
	}
	return nil
}

func runCreate(c *client, p *parsed) error {
	if len(p.positionals) == 0 {
		return usageError("create requires a map id")
	}
	scale := 1
	if value := p.values["--scale"]; value != "" {
		n, err := strconv.Atoi(value)
		if err != nil || n < 1 {
			return usageError("--scale must be >= 1")
		}
		scale = n
	} else if value := p.values["--replicas"]; value != "" {
		n, err := strconv.Atoi(value)
		if err != nil || n < 1 {
			return usageError("--replicas must be >= 1")
		}
		scale = n
	}
	baseName := p.values["--name"]
	names := []string{}
	for _, mapID := range p.positionals {
		targets := []string{}
		if scale == 1 {
			name := baseName
			if name == "" {
				name = mapID
			}
			targets = append(targets, name)
		} else {
			base := baseName
			if base == "" {
				base = mapID
			}
			for i := 1; i <= scale; i++ {
				targets = append(targets, fmt.Sprintf("%s-%d", base, i))
			}
		}
		for _, name := range targets {
			if _, err := sdkResult(c.Create(context.Background(), sdk.CreateOptions{MapID: mapID, ID: name})); err != nil {
				return err
			}
			names = append(names, name)
		}
	}
	created, err := fetchInstances(c, names)
	if err != nil {
		return err
	}
	if p.json {
		printJSON("create", created)
		return nil
	}
	if !p.flags["--quiet"] {
		for _, m := range created {
			fmt.Printf("created  %v  map=%v  state=%v\n", m["id"], m["mapId"], m["state"])
		}
	}
	return nil
}

func runUp(c *client, p *parsed) error {
	maps := append([]string{}, p.positionals...)
	if len(maps) == 0 {
		return usageError("run requires a map id")
	}
	replicas := 1
	if value := p.values["--replicas"]; value != "" {
		n, err := strconv.Atoi(value)
		if err != nil || n < 1 {
			return usageError("--replicas must be >= 1")
		}
		replicas = n
	}
	baseName := p.values["--name"]
	allNames := []string{}
	for _, mapID := range maps {
		names := []string{}
		if replicas == 1 {
			names = []string{baseName}
			if names[0] == "" {
				names[0] = mapID
			}
		} else {
			base := baseName
			if base == "" {
				base = mapID
			}
			for i := 1; i <= replicas; i++ {
				names = append(names, fmt.Sprintf("%s-%d", base, i))
			}
		}
		for _, name := range names {
			allNames = append(allNames, name)
			if _, err := sdkResult(c.Create(context.Background(), sdk.CreateOptions{MapID: mapID, ID: name})); err != nil {
				return err
			}
			if _, err := sdkResult(c.Start(context.Background(), name)); err != nil {
				return err
			}
		}
	}
	created, err := fetchInstances(c, allNames)
	if err != nil {
		return err
	}
	if p.json {
		printJSON("run", created)
		return nil
	}
	if !p.flags["--quiet"] {
		for _, m := range created {
			fmt.Printf("created  %v  map=%v  state=%v\n", m["id"], m["mapId"], m["state"])
		}
	}
	return nil
}

func fetchInstances(c *client, names []string) ([]map[string]any, error) {
	result := []map[string]any{}
	for _, name := range names {
		data, err := sdkResult(c.InspectRaw(context.Background(), name))
		if err != nil {
			return nil, err
		}
		var m map[string]any
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		result = append(result, m)
	}
	return result, nil
}

func waitInstance(c *client, id string, terminal []string, timeout time.Duration) (map[string]any, error) {
	deadline := time.Now().Add(timeout)
	for {
		data, err := sdkResult(c.InspectRaw(context.Background(), id))
		if err != nil {
			return nil, err
		}
		var inst map[string]any
		if err := json.Unmarshal(data, &inst); err != nil {
			return nil, err
		}
		state := fmt.Sprint(inst["state"])
		for _, target := range terminal {
			if state == target {
				return inst, nil
			}
		}
		if state == "error" {
			return nil, runtimeError("INSTANCE_ERROR", fmt.Sprint(inst["error"]))
		}
		if time.Now().After(deadline) {
			return nil, runtimeError("TIMEOUT", "instance did not reach requested state: "+id)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func runMapAction(c *client, p *parsed) error {
	if len(p.positionals) == 0 {
		return usageError(p.command + " requires an instance id")
	}
	results := make([]map[string]any, 0, len(p.positionals))
	opts := sdk.StopOptions{}
	if value, ok := p.values["--timeout"]; ok {
		n, err := strconv.Atoi(value)
		if err != nil || n < 0 || n > 2147483 {
			return usageError("--timeout requires seconds between 0 and 2147483")
		}
		opts.TimeoutSeconds = &n
	}
	ctx := context.Background()
	for _, id := range p.positionals {
		var err error
		switch p.command {
		case "start":
			_, err = c.Start(ctx, id)
		case "stop":
			_, err = c.StopWithOptions(ctx, id, opts)
		case "restart":
			_, err = c.RestartWithOptions(ctx, id, opts)
		case "rm":
			if err := c.Remove(ctx, id, p.flags["--force"]); err != nil {
				return cliErr(err)
			}
			if p.json {
				results = append(results, map[string]any{"id": id})
			} else {
				fmt.Printf("removed  %s\n", id)
			}
			continue
		}
		if err != nil {
			return cliErr(err)
		}
		terminal := []string{"running"}
		if p.command == "stop" {
			terminal = []string{"stopped", "created"}
		}
		inst, err := waitInstance(c, id, terminal, 15*time.Second)
		if err != nil {
			return err
		}
		if p.json {
			results = append(results, inst)
		} else if !p.flags["--quiet"] {
			verb := p.command + "ed"
			switch p.command {
			case "start":
				verb = "started"
			case "stop":
				verb = "stopped"
			case "restart":
				verb = "restarted"
			}
			fmt.Printf("%s  %v  map=%v  state=%v\n", verb, inst["id"], inst["mapId"], inst["state"])
		}
	}
	if p.json {
		if len(results) == 1 {
			printJSON(p.command, results[0])
		} else {
			printJSON(p.command, results)
		}
	}
	return nil
}

func findArchiveInCwd(exts ...string) (string, error) {
	dirs := []string{".", "dist"}
	seen := map[string]bool{}
	var found []string
	for _, dir := range dirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			if !slices.Contains(exts, strings.ToLower(filepath.Ext(entry.Name()))) {
				continue
			}
			full := filepath.Join(dir, entry.Name())
			if seen[full] {
				continue
			}
			seen[full] = true
			found = append(found, full)
		}
	}
	if len(found) == 0 {
		return "", usageError("no archive in current directory; pass an archive path")
	}
	if len(found) > 1 {
		return "", usageError("multiple archives in current directory: " + strings.Join(found, ", "))
	}
	return found[0], nil
}

const help = `feather [--socket <path>] [--json] COMMAND

  load [archive] [--replace] [--purge-data]
  maps | inspect MAP | rmi MAP [--force]
  create MAP... [--name NAME] [--replicas N]
  run MAP... [--name NAME] [--replicas N]
  up <archive|MAP> [--name NAME] [--scale N] [--recreate]
  ps [--quiet] [--wide]
  start INSTANCE...
  stop|restart INSTANCE... [--timeout SECONDS]
  rm INSTANCE... [--force]
  logs INSTANCE [--tail N] [-f|--follow] [--raw]
  eval INSTANCE -- CODE

Set FEATHER_SOCKET or use --socket. Start featherd separately.`

func main() {
	if len(os.Args) == 2 && (os.Args[1] == "--help" || os.Args[1] == "-h") {

		fmt.Println(help)

		return
	}
	if len(os.Args) == 2 && os.Args[1] == "--version" {
		fmt.Println("feather " + version)
		return
	}
	p, err := parse(os.Args[1:])
	if err != nil {
		if slices.Contains(os.Args[1:], "--json") {
			printErrorJSON("", err)
		} else {
			printHumanError(err)
		}
		var ce *cliError
		if errors.As(err, &ce) {
			os.Exit(ce.exit)
		}
		os.Exit(1)
	}
	if p.flags["--help"] || p.flags["-h"] {

		fmt.Println(help)

		return
	}
	if p.flags["--version"] {
		fmt.Println("feather " + version)
		return
	}
	allowed := map[string]bool{
		"load": true, "maps": true, "inspect": true, "create": true, "up": true, "run": true,
		"start": true, "stop": true, "restart": true, "ps": true, "logs": true,
		"eval": true, "rm": true, "rmi": true,
	}

	if !allowed[p.command] {
		err := usageError("unknown command: " + p.command)
		if p.json {
			printErrorJSON(p.command, err)
		} else {
			printHumanError(err)
		}
		os.Exit(2)
	}
	if err := run(p); err != nil {
		if p.json {
			printErrorJSON(p.command, err)
		} else {
			printHumanError(err)
		}
		var ce *cliError
		if errors.As(err, &ce) {
			os.Exit(ce.exit)
		}
		os.Exit(1)
	}
}

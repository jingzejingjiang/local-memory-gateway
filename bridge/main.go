// memory-bridge connects an MCP stdio client to an already-running local gateway.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const (
	maxLine    = 1 << 20
	maxReply   = 16 << 20
	maxPending = 8
)

var configureDesktop func(string, string) (func(error) bool, error)

var unavailable = errors.New("gateway unavailable")

func portNumber() (int, error) {
	port := 8765
	if v, ok := os.LookupEnv("MEMORY_SHARED_PORT"); ok {
		n, err := strconv.Atoi(v)
		if err != nil {
			return 0, err
		}
		port = n
	} else if home := os.Getenv("MEMORY_HOME"); home != "" {
		data, err := os.ReadFile(filepath.Join(home, "memory.settings.json"))
		if err == nil {
			var cfg struct{ Port json.RawMessage }
			if err = json.Unmarshal(bytes.TrimPrefix(data, []byte("\xef\xbb\xbf")), &cfg); err != nil {
				return 0, err
			}
			if cfg.Port != nil {
				n, err := strconv.Atoi(string(cfg.Port))
				if err != nil {
					return 0, err
				}
				port = n
			}
		} else if !os.IsNotExist(err) {
			return 0, err
		}
	}
	if port < 1025 || port > 65535 {
		return 0, errors.New("invalid port")
	}
	return port, nil
}

type bridge struct {
	start  func(error) bool
	url    string
	client *http.Client
	ready  atomic.Bool
	boot   sync.Mutex
}

func newBridge(port int) *bridge {
	return &bridge{
		url: "http://127.0.0.1:" + strconv.Itoa(port) + "/mcp",
		client: &http.Client{
			Timeout:       95 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
			Transport: &http.Transport{Proxy: nil, DisableCompression: true, MaxResponseHeaderBytes: 16384,
				IdleConnTimeout: 30 * time.Second, MaxIdleConnsPerHost: maxPending},
		},
	}
}

type message struct {
	JSONRPC string
	Method  string
	ID      json.RawMessage
	Result  json.RawMessage
	Error   json.RawMessage
}

func (b *bridge) post(ctx context.Context, body []byte, id json.RawMessage) ([]byte, error) {
	// A non-rewindable body prevents automatic replay on a stale connection.
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.url, io.NopCloser(bytes.NewReader(body)))
	if err != nil {
		return nil, unavailable
	}
	req.ContentLength = int64(len(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	res, err := b.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusAccepted && id == nil {
		return nil, nil
	}
	if id == nil || res.StatusCode != http.StatusOK {
		return nil, unavailable
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxReply+1))
	if err != nil || len(raw) > maxReply {
		return nil, unavailable
	}
	var response message
	if json.Unmarshal(raw, &response) != nil || response.JSONRPC != "2.0" || !sameID(response.ID, id) || (response.Result == nil) == (response.Error == nil) {
		return nil, unavailable
	}
	var out bytes.Buffer
	if json.Compact(&out, raw) != nil {
		return nil, unavailable
	}
	return out.Bytes(), nil
}

func sameID(a, b json.RawMessage) bool {
	if bytes.Equal(a, b) {
		return true
	}
	if len(a) == 0 || len(b) == 0 || a[0] != '"' || b[0] != '"' {
		return false
	}
	var x, y string
	return json.Unmarshal(a, &x) == nil && json.Unmarshal(b, &y) == nil && x == y
}

func (b *bridge) check() error {
	if b.start == nil && b.ready.Load() {
		return nil
	}
	b.boot.Lock()
	defer b.boot.Unlock()
	if b.start == nil && b.ready.Load() {
		return nil
	}
	// In desktop mode, probe before forwarding even when the server was
	// previously available. The supervisor may have exited during idle.
	timeout := 2500 * time.Millisecond
	if b.start != nil {
		timeout = 8 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	probe := []byte(`{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"memory-bridge","version":"0.2.0"}}}`)
	raw, err := b.post(ctx, probe, json.RawMessage("0"))
	// Retry only the internal initialize probe, never a client request.
	if err != nil && b.start != nil && b.start(err) {
		for err != nil && ctx.Err() == nil {
			time.Sleep(120 * time.Millisecond)
			raw, err = b.post(ctx, probe, json.RawMessage("0"))
		}
	}
	if err != nil {
		return err
	}
	var r struct {
		Result struct {
			ServerInfo struct{ Name, Version string }
		}
	}
	if json.Unmarshal(raw, &r) != nil {
		return unavailable
	}
	info := r.Result.ServerInfo
	if info.Name != "memory" || (info.Version != "0.1.0" && info.Version != "0.2.0") {
		return unavailable
	}
	b.ready.Store(true)
	return nil
}

func rpcError(id json.RawMessage, code int, msg string) []byte {
	if id == nil {
		id = json.RawMessage("null")
	}
	return []byte(fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"error":{"code":%d,"message":%q}}`, id, code, msg))
}

func validID(id json.RawMessage) bool {
	if id == nil || len(id) > 0 && id[0] == '"' {
		return true
	}
	n, err := strconv.ParseInt(string(id), 10, 64)
	return err == nil && n >= -9007199254740991 && n <= 9007199254740991
}

func (b *bridge) dispatch(data []byte) []byte {
	if !utf8.Valid(data) || !json.Valid(data) {
		return rpcError(nil, -32700, "Parse error")
	}
	var req message
	if json.Unmarshal(data, &req) != nil || req.JSONRPC != "2.0" || req.Method == "" || !validID(req.ID) {
		return rpcError(nil, -32600, "Invalid request")
	}
	if b.check() == nil {
		answer, err := b.post(context.Background(), data, req.ID)
		if err == nil {
			return answer
		}
		b.ready.Store(false)
	}
	if req.ID == nil {
		return nil
	}
	return rpcError(req.ID, -32000, "Service unavailable. Verify writes before retrying.")
}

func (b *bridge) serve(input io.Reader, output io.Writer) error {
	reader := bufio.NewReaderSize(input, 16384)
	var wg sync.WaitGroup
	var lock sync.Mutex
	var writeErr error
	emit := func(line []byte) {
		if len(line) == 0 {
			return
		}
		lock.Lock()
		defer lock.Unlock()
		if writeErr == nil {
			_, writeErr = output.Write(append(line, '\n'))
		}
	}
	slots := make(chan struct{}, maxPending)
	var line []byte
	var tooLarge bool
	for {
		part, err := reader.ReadSlice('\n')
		if !tooLarge {
			if len(line)+len(part) > maxLine+2 {
				tooLarge = true
			} else {
				line = append(line, part...)
			}
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		if err != nil && err != io.EOF {
			wg.Wait()
			return err
		}
		line = bytes.TrimSuffix(bytes.TrimSuffix(line, []byte("\n")), []byte("\r"))
		if tooLarge || len(line) > maxLine {
			emit(rpcError(nil, -32600, "Message too large"))
		} else if len(bytes.TrimSpace(line)) != 0 {
			slots <- struct{}{}
			wg.Add(1)
			go func(data []byte) {
				defer wg.Done()
				defer func() { <-slots }()
				emit(b.dispatch(data))
			}(line)
		}
		line = nil
		tooLarge = false
		if err == io.EOF {
			break
		}
	}
	wg.Wait()
	return writeErr
}

func main() {
	var start func(error) bool
	var err error
	if len(os.Args) > 1 {
		if len(os.Args) != 4 || os.Args[1] != "--desktop" || configureDesktop == nil {
			fmt.Fprintln(os.Stderr, "Invalid bridge options")
			os.Exit(2)
		}
		start, err = configureDesktop(os.Args[2], os.Args[3])
		if err != nil {
			fmt.Fprintln(os.Stderr, "Invalid desktop gateway paths")
			os.Exit(2)
		}
	}
	port, err := portNumber()
	if err != nil {
		fmt.Fprintln(os.Stderr, "Invalid gateway port or settings file")
		os.Exit(2)
	}
	b := newBridge(port)
	b.start = start
	if err = b.serve(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "Bridge I/O failed")
		os.Exit(1)
	}
}

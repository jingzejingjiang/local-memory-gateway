package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestPort(t *testing.T) {
	t.Setenv("MEMORY_SHARED_PORT", "")
	if err := os.Unsetenv("MEMORY_SHARED_PORT"); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MEMORY_HOME", t.TempDir())
	if n, err := portNumber(); n != 8765 || err != nil {
		t.Fatal(n, err)
	}
	path := filepath.Join(os.Getenv("MEMORY_HOME"), "memory.settings.json")
	if err := os.WriteFile(path, []byte(`{"port":8877}`), 0600); err != nil {
		t.Fatal(err)
	}
	if n, err := portNumber(); n != 8877 || err != nil {
		t.Fatal(n, err)
	}
	t.Setenv("MEMORY_SHARED_PORT", "9999")
	if n, err := portNumber(); n != 9999 || err != nil {
		t.Fatal(n, err)
	}
	for _, v := range []string{"1", "65536", "http://example.org", "-1", "8080/"} {
		t.Setenv("MEMORY_SHARED_PORT", v)
		if _, err := portNumber(); err == nil {
			t.Fatal(v)
		}
	}
}

func testBridge(t *testing.T, v string, handler http.HandlerFunc) *bridge {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/mcp" || r.Method != "POST" {
			t.Error("invalid destination")
		}
		var msg message
		if err := json.NewDecoder(r.Body).Decode(&msg); err != nil {
			t.Error(err)
			return
		}
		if msg.Method == "initialize" {
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":0,"result":{"serverInfo":{"name":"memory","version":%q}}}`, v)
			return
		}
		if msg.Method == "notifications/initialized" {
			w.WriteHeader(202)
			return
		}
		if handler != nil {
			handler(w, r)
			return
		}
		fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{}}`, msg.ID)
	}))
	t.Cleanup(srv.Close)
	b := newBridge(srv.Listener.Addr().(*net.TCPAddr).Port)
	t.Cleanup(b.client.CloseIdleConnections)
	return b
}
func TestStdio(t *testing.T) {
	for _, v := range []string{"0.1.0", "0.2.0"} {
		b := testBridge(t, v, nil)
		var in, out bytes.Buffer
		fmt.Fprintln(&in, `{"jsonrpc":"2.0","method":"notifications/initialized"}`)
		fmt.Fprintln(&in, "")
		for i := 0; i < 50; i++ {
			fmt.Fprintf(&in, "{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"id\":%d}\r\n", i)
		}
		if err := b.serve(&in, &out); err != nil {
			t.Fatal(err)
		}
		found := map[int]bool{}
		for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
			var msg struct {
				ID     int
				Result json.RawMessage
			}
			if err := json.Unmarshal([]byte(line), &msg); err != nil || msg.Result == nil || found[msg.ID] {
				t.Fatal(line)
			}
			found[msg.ID] = true
		}
		if len(found) != 50 {
			t.Fatal(len(found))
		}
	}
}
func TestMalformedAndOversized(t *testing.T) {
	b := testBridge(t, "0.2.0", nil)
	var out bytes.Buffer
	in := strings.NewReader(strings.Repeat("x", maxLine+5) + "\n{\n" + `{"jsonrpc":"2.0","id":"test","method":"ping"}`)
	if err := b.serve(in, &out); err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{"-32600", "-32700", `"id":"test"`} {
		if !strings.Contains(out.String(), s) {
			t.Fatal("missing", s)
		}
	}
}
func TestNoReplayOrRedirect(t *testing.T) {
	for _, status := range []int{200, 307, 500} {
		var count atomic.Int32
		b := testBridge(t, "0.2.0", func(w http.ResponseWriter, r *http.Request) {
			count.Add(1)
			w.Header().Set("Location", "/mcp")
			w.WriteHeader(status)
			fmt.Fprint(w, `{"jsonrpc":"2.0","id":444,"result":{"text":"hidden"}}`)
		})
		reply := string(b.dispatch([]byte(`{"jsonrpc":"2.0","method":"tools/call","id":1,"params":{"name":"memory_store","arguments":{"content":"hidden"}}}`)))
		if count.Load() != 1 || strings.Contains(reply, "hidden") || !strings.Contains(reply, "-32000") {
			t.Fatal(count.Load(), reply)
		}
	}
}
func TestWrongGatewayVersion(t *testing.T) {
	b := testBridge(t, "unrecognized", func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected forward") })
	if !bytes.Contains(b.dispatch([]byte(`{"jsonrpc":"2.0","id":1,"method":"ping"}`)), []byte("-32000")) {
		t.Fatal("accepted unknown version")
	}
}

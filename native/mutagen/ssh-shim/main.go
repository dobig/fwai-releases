// Command ssh is what Mutagen runs as `ssh.exe`/`scp.exe` on Windows (found through
// MUTAGEN_SSH_PATH) for fwai cloud sync (dobig/fwai_code#417). It never runs a real ssh: it hands
// its arguments and stdio to the local fwai server over loopback TCP, authenticated with the
// per-run token, and exits with the code the server sends. The protocol is the one in
// apps/server/src/fwai/localSync/shimProtocol.ts; change both together.
package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
)

const (
	protocolVersion = 1
	portEnv         = "FWAI_SYNC_SHIM_PORT"
	tokenEnv        = "FWAI_SYNC_SHIM_TOKEN"

	frameStdout = 1
	frameStderr = 2
	frameExit   = 3
	// Larger than the server's 1 MiB frames, so a bad length cannot make us allocate much.
	frameMaxPayload = 4 << 20

	// Never 126/127: Mutagen would then try to install an agent over scp.
	failureExitCode = 1
)

type header struct {
	V     int      `json:"v"`
	Token string   `json:"token"`
	Tool  string   `json:"tool"`
	Args  []string `json:"args"`
}

// toolName is `ssh` or `scp`, from the name this executable was started as.
func toolName(argv0 string) string {
	base := strings.ToLower(filepath.Base(strings.ReplaceAll(argv0, `\`, "/")))
	return strings.TrimSuffix(base, ".exe")
}

func headerLine(token, tool string, args []string) ([]byte, error) {
	if args == nil {
		args = []string{}
	}
	line, err := json.Marshal(header{V: protocolVersion, Token: token, Tool: tool, Args: args})
	if err != nil {
		return nil, err
	}
	return append(line, '\n'), nil
}

type halfCloser interface {
	net.Conn
	CloseWrite() error
}

// run bridges one invocation and returns the exit code.
func run(argv []string, getenv func(string) string, stdin io.Reader, stdout, stderr io.Writer, dial func(address string) (net.Conn, error)) int {
	port, token := getenv(portEnv), getenv(tokenEnv)
	if port == "" || token == "" {
		fmt.Fprintln(stderr, "fwai sync: this ssh only runs under the fwai desktop app")
		return failureExitCode
	}
	line, err := headerLine(token, toolName(argv[0]), argv[1:])
	if err != nil {
		fmt.Fprintf(stderr, "fwai sync: %v\n", err)
		return failureExitCode
	}
	conn, err := dial(net.JoinHostPort("127.0.0.1", port))
	if err != nil {
		fmt.Fprintf(stderr, "fwai sync: the desktop app is not reachable (%v)\n", err)
		return failureExitCode
	}
	defer conn.Close()
	if _, err := conn.Write(line); err != nil {
		fmt.Fprintf(stderr, "fwai sync: the desktop app is not reachable (%v)\n", err)
		return failureExitCode
	}
	go func() {
		_, _ = io.Copy(conn, stdin)
		// The server reads this as the agent's stdin ending.
		if closer, ok := conn.(halfCloser); ok {
			_ = closer.CloseWrite()
		}
	}()
	return readFrames(bufio.NewReader(conn), stdout, stderr)
}

// readFrames copies the server's frames to stdio until it closes; the exit frame sets the code.
func readFrames(conn io.Reader, stdout, stderr io.Writer) int {
	code := failureExitCode
	var head [5]byte
	for {
		if _, err := io.ReadFull(conn, head[:]); err != nil {
			return code
		}
		length := binary.BigEndian.Uint32(head[1:])
		if length > frameMaxPayload {
			fmt.Fprintln(stderr, "fwai sync: the desktop app sent a malformed frame")
			return failureExitCode
		}
		payload := make([]byte, length)
		if _, err := io.ReadFull(conn, payload); err != nil {
			return code
		}
		switch head[0] {
		case frameStdout:
			// Mutagen went away; nothing left to do.
			if _, err := stdout.Write(payload); err != nil {
				return code
			}
		case frameStderr:
			_, _ = stderr.Write(payload)
		case frameExit:
			if len(payload) == 4 {
				code = int(int32(binary.BigEndian.Uint32(payload)))
			}
		}
	}
}

func main() {
	dial := func(address string) (net.Conn, error) { return net.Dial("tcp", address) }
	os.Exit(run(os.Args, os.Getenv, os.Stdin, os.Stdout, os.Stderr, dial))
}

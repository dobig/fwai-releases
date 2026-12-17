package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

const echoArgsEnv = "FWAI_SSH_SHIM_TEST_ECHO_ARGS"

// With echoArgsEnv set, the test binary prints the arguments it received, so a test can see how
// the operating system hands Mutagen's arguments to a child (on Windows: one command line).
func TestMain(m *testing.M) {
	if os.Getenv(echoArgsEnv) == "1" {
		_ = json.NewEncoder(os.Stdout).Encode(os.Args[1:])
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// What Mutagen 0.18 passes, plus words a naive cmd.exe or shell launcher would split or mangle.
var mutagenArgs = []string{
	"-oConnectTimeout=5",
	"-oServerAliveInterval=10",
	"-oServerAliveCountMax=1",
	"-o", "LogLevel=ERROR",
	"fwai-abcdefgh12",
	".mutagen/agents/0.18.1/mutagen-agent synchronizer --log-level=info",
	`C:\Users\张 三\My Project\`,
	`quote " and ^ & | < > % !`,
	"",
}

func TestArgumentsSurviveTheProcessBoundary(t *testing.T) {
	cmd := exec.Command(os.Args[0], mutagenArgs...)
	cmd.Env = append(os.Environ(), echoArgsEnv+"=1")
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, mutagenArgs) {
		t.Fatalf("arguments changed on the way:\n got %q\nwant %q", got, mutagenArgs)
	}
}

func TestToolName(t *testing.T) {
	for argv0, want := range map[string]string{
		`C:\Users\me\AppData\Roaming\fwai\fwai-sync\bin\ssh.exe`: "ssh",
		`C:\fwai\bin\SCP.EXE`: "scp",
		"/home/me/bin/ssh":    "ssh",
		"ssh":                 "ssh",
	} {
		if got := toolName(argv0); got != want {
			t.Errorf("toolName(%q) = %q, want %q", argv0, got, want)
		}
	}
}

func TestHeaderLine(t *testing.T) {
	line, err := headerLine("tok", "ssh", mutagenArgs)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasSuffix(line, []byte("\n")) || bytes.Count(line, []byte("\n")) != 1 {
		t.Fatalf("header must be one line: %q", line)
	}
	var decoded header
	if err := json.Unmarshal(line, &decoded); err != nil {
		t.Fatal(err)
	}
	want := header{V: 1, Token: "tok", Tool: "ssh", Args: mutagenArgs}
	if !reflect.DeepEqual(decoded, want) {
		t.Fatalf("got %+v, want %+v", decoded, want)
	}
	empty, _ := headerLine("tok", "scp", nil)
	if !bytes.Contains(empty, []byte(`"args":[]`)) {
		t.Fatalf("no arguments must still be an array: %q", empty)
	}
}

func frame(kind byte, payload []byte) []byte {
	out := make([]byte, 5, 5+len(payload))
	out[0] = kind
	binary.BigEndian.PutUint32(out[1:], uint32(len(payload)))
	return append(out, payload...)
}

func exitFrame(code int32) []byte {
	payload := make([]byte, 4)
	binary.BigEndian.PutUint32(payload, uint32(code))
	return frame(frameExit, payload)
}

func TestReadFrames(t *testing.T) {
	var stdout, stderr bytes.Buffer
	stream := bytes.Join([][]byte{
		frame(frameStdout, []byte("out ")),
		frame(frameStderr, []byte("err")),
		frame(frameStdout, []byte("more")),
		exitFrame(-2),
	}, nil)
	if code := readFrames(bytes.NewReader(stream), &stdout, &stderr); code != -2 {
		t.Fatalf("code %d", code)
	}
	if stdout.String() != "out more" || stderr.String() != "err" {
		t.Fatalf("stdout %q stderr %q", stdout.String(), stderr.String())
	}
}

func TestReadFramesWithoutExitFails(t *testing.T) {
	var stdout, stderr bytes.Buffer
	// A frame cut short, as when the server dies mid-write.
	stream := append(frame(frameStdout, []byte("x")), frameStdout, 0, 0)
	if code := readFrames(bytes.NewReader(stream), &stdout, &stderr); code != failureExitCode {
		t.Fatalf("code %d", code)
	}
}

func TestReadFramesRefusesAHugeLength(t *testing.T) {
	var stdout, stderr bytes.Buffer
	stream := []byte{frameStdout, 0xff, 0xff, 0xff, 0xff}
	if code := readFrames(bytes.NewReader(stream), &stdout, &stderr); code != failureExitCode {
		t.Fatalf("code %d", code)
	}
	if !strings.Contains(stderr.String(), "malformed") {
		t.Fatalf("stderr %q", stderr.String())
	}
}

type brokenWriter struct{}

func (brokenWriter) Write([]byte) (int, error) { return 0, errors.New("pipe closed") }

func TestStopsWhenMutagenStopsReading(t *testing.T) {
	var stderr bytes.Buffer
	stream := append(frame(frameStdout, []byte("x")), exitFrame(0)...)
	if code := readFrames(bytes.NewReader(stream), brokenWriter{}, &stderr); code != failureExitCode {
		t.Fatalf("code %d", code)
	}
}

func env(values map[string]string) func(string) string {
	return func(key string) string { return values[key] }
}

func TestRefusesToRunOutsideTheApp(t *testing.T) {
	var stderr bytes.Buffer
	dial := func(string) (net.Conn, error) { t.Fatal("must not dial"); return nil, nil }
	code := run([]string{"ssh"}, env(nil), strings.NewReader(""), io.Discard, &stderr, dial)
	if code != failureExitCode || !strings.Contains(stderr.String(), "only runs under") {
		t.Fatalf("code %d stderr %q", code, stderr.String())
	}
}

func TestReportsAnUnreachableServer(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
	listener.Close()
	var stderr bytes.Buffer
	dial := func(address string) (net.Conn, error) { return net.Dial("tcp", address) }
	code := run([]string{"ssh"}, env(map[string]string{portEnv: port, tokenEnv: "t"}), strings.NewReader(""), io.Discard, &stderr, dial)
	if code != failureExitCode || !strings.Contains(stderr.String(), "not reachable") {
		t.Fatalf("code %d stderr %q", code, stderr.String())
	}
}

// A stand-in for the fwai server's shim listener: checks the header, reads stdin to its end
// (which only arrives through the shim's half-close), answers it upper-cased and exits 7.
func TestBridgesStdioOverLoopbackAndHalfCloses(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	served := make(chan error, 1)
	go func() {
		served <- func() error {
			conn, err := listener.Accept()
			if err != nil {
				return err
			}
			defer conn.Close()
			reader := bufio.NewReader(conn)
			line, err := reader.ReadBytes('\n')
			if err != nil {
				return err
			}
			var got header
			if err := json.Unmarshal(line, &got); err != nil {
				return err
			}
			want := header{V: 1, Token: "secret", Tool: "ssh", Args: mutagenArgs}
			if !reflect.DeepEqual(got, want) {
				return errors.New("header mismatch: " + string(line))
			}
			stdin, err := io.ReadAll(reader)
			if err != nil {
				return err
			}
			// The shim half-closed its side and still reads ours.
			_, err = conn.Write(bytes.Join([][]byte{
				frame(frameStdout, bytes.ToUpper(stdin)),
				frame(frameStderr, []byte("agent says hi\n")),
				exitFrame(7),
			}, nil))
			return err
		}()
	}()
	port := strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
	var stdout, stderr bytes.Buffer
	dial := func(address string) (net.Conn, error) { return net.Dial("tcp", address) }
	code := run(
		append([]string{`C:\fwai\bin\ssh.exe`}, mutagenArgs...),
		env(map[string]string{portEnv: port, tokenEnv: "secret"}),
		strings.NewReader("hello 世界"),
		&stdout, &stderr, dial,
	)
	if err := <-served; err != nil {
		t.Fatal(err)
	}
	if code != 7 || stdout.String() != "HELLO 世界" || stderr.String() != "agent says hi\n" {
		t.Fatalf("code %d stdout %q stderr %q", code, stdout.String(), stderr.String())
	}
}

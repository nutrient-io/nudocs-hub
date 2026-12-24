package main

import (
	"context"
	_ "embed"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"

	"golang.org/x/term"
)

// Release builds set version from the CLI release tag. Keep the source-build
// default aligned with the currently published installer until it changes.
var version = "0.1.0"

//go:embed help.txt
var usage string

type cli struct {
	stdin              *os.File
	stdout, stderr     io.Writer
	terminal           bool
	stderrTerminal     bool
	configDir          string
	startUpdateCheckFn func(context.Context) <-chan string
	secrets            []string
	auth               *config
	authEphemeral      bool
	outputError        error
}

func main() {
	dir := defaultConfigDir()
	c := &cli{
		stdin: os.Stdin, stdout: os.Stdout, stderr: os.Stderr, configDir: dir,
		terminal:       term.IsTerminal(int(os.Stdout.Fd())),
		stderrTerminal: term.IsTerminal(int(os.Stderr.Fd())),
	}
	code := c.run(os.Args[1:])
	cleanupCloudRuntime()
	os.Exit(code)
}

type usageError string

func (e usageError) Error() string { return string(e) }

func wantsHelp(args []string) bool {
	for _, arg := range args {
		if arg == "--" {
			return false
		}
		if arg == "--help" || arg == "-h" {
			return true
		}
	}
	return false
}

func (c *cli) secret(token string) {
	if len(token) >= 8 && !slices.Contains(c.secrets, token) {
		c.secrets = append(c.secrets, token)
	}
}

func (c *cli) redact(s string) string {
	for _, secret := range c.secrets {
		s = strings.ReplaceAll(s, secret, "[redacted]")
	}
	return s
}

func (c *cli) out(format string, args ...any) {
	if c.outputError == nil {
		_, c.outputError = io.WriteString(c.stdout, c.redact(fmt.Sprintf(format, args...)))
	}
}

func (c *cli) note(format string, args ...any) {
	_, _ = io.WriteString(c.stderr, c.redact(fmt.Sprintf(format, args...)))
}

func (c *cli) run(args []string) int {
	if len(args) == 0 {
		c.note("%s", usage)
		return 2
	}
	switch args[0] {
	case "help", "--help", "-h":
		c.out("%s", usage)
	case "--version", "-v":
		c.out("hub %s\n", version)
	default:
		command, exists := commands[args[0]]
		management := slices.Contains([]string{"up", "stop", "doctor", "profile", "deploy", "backup-tools", "fly", "vercel", "cloudflare"}, args[0])
		if isFlyShortcut(args[0]) {
			management, exists = true, true
			command = func(c *cli, rest []string) error { return c.flyDispatch(append([]string{args[0]}, rest...), true) }
		}
		if !exists {
			c.note("hub: unknown command '%s'; see nhub --help\n", args[0])
			return 2
		}
		if wantsHelp(args[1:]) {
			c.out("%s", usage)
			break
		}
		var (
			updateCh    <-chan string
			cancelCheck context.CancelFunc
		)
		// Local lifecycle commands do not use the logged-in Hub or its updater.
		// The final stderr line of wait is reserved for its cursor.
		if args[0] != "self-update" && args[0] != "wait" && !management {
			var checkCtx context.Context
			checkCtx, cancelCheck = context.WithCancel(context.Background())
			defer cancelCheck()
			if c.startUpdateCheckFn != nil {
				updateCh = c.startUpdateCheckFn(checkCtx)
			} else {
				updateCh = c.startUpdateCheck(checkCtx)
			}
		}
		emitUpdateNotice := func() {
			if updateCh == nil {
				return
			}
			select {
			case next := <-updateCh:
				if next != "" && c.claimUpdateNotice(next) {
					c.note("nhub %s is available (installed: %s). Run 'nhub self-update' to upgrade.\n", next, version)
				}
			default:
				cancelCheck()
			}
		}
		if err := command(c, args[1:]); err != nil {
			c.note("hub: %s\n", err)
			emitUpdateNotice()
			if _, ok := err.(usageError); ok {
				return 2
			}
			return 1
		}
		emitUpdateNotice()
	}
	if c.outputError != nil {
		c.note("hub: cannot write stdout: %s\n", c.outputError)
		return 1
	}
	return 0
}

var commands = map[string]func(*cli, []string) error{
	"up": localCommand("up"), "doctor": (*cli).routeDoctor, "stop": localCommand("stop"),
	"profile":      (*cli).profile,
	"fly":          (*cli).fly,
	"cloudflare":   (*cli).cloudflare,
	"vercel":       (*cli).vercel,
	"deploy":       (*cli).deploy,
	"backup-tools": (*cli).backupTools,
	"self-update":  (*cli).selfUpdate,
	"login":        (*cli).login, "whoami": (*cli).whoami, "logout": (*cli).logout,
	"publish": (*cli).publish, "update": (*cli).update, "rename": (*cli).rename, "get": (*cli).get,
	"download": (*cli).download, "list": (*cli).list, "search": (*cli).search,
	"share": (*cli).share, "slack-post": (*cli).slackPost,
	"comments": (*cli).comments, "comment": (*cli).comment, "reply": (*cli).reply,
	"resolve": (*cli).resolve, "reopen": (*cli).reopen, "wait": (*cli).wait,
	"collections": (*cli).collections, "state": (*cli).state, "files": (*cli).files,
	"approvals": (*cli).approvals,
}

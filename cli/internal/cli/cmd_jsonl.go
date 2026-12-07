package cli

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/uvwt/nexusdock-workers/cli/internal/jsonl"
)

func (a *App) runJSONL(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("jsonl", flag.ContinueOnError)
	fs.SetOutput(a.stderr)
	fileFlag := fs.String("file", "", "Read JSONL commands from file instead of stdin")
	fileShort := fs.String("f", "", "Read JSONL commands from file (shorthand)")
	nodeFlag := fs.String("node", "", "Default node_id or name for JSONL commands")
	concurrency := fs.Int("concurrency", 1, "Worker concurrency (1 preserves strict input order)")
	failFast := fs.Bool("fail-fast", false, "Stop immediately on the first failed line")
	if err := fs.Parse(args); err != nil {
		return err
	}

	c, cfg, err := a.newClient()
	if err != nil {
		return err
	}

	var reader io.Reader = a.stdin
	inFile := strings.TrimSpace(*fileFlag)
	if inFile == "" {
		inFile = strings.TrimSpace(*fileShort)
	}
	if inFile != "" && inFile != "-" {
		f, err := os.Open(inFile)
		if err != nil {
			return fmt.Errorf("open jsonl file %s: %w", inFile, err)
		}
		defer f.Close()
		reader = f
	}

	defaultNode := firstNonEmpty(*nodeFlag, a.opts.DefaultNode, cfg.DefaultNode)
	runner := jsonl.New(c, jsonl.Options{
		DefaultNode: defaultNode,
		Concurrency: *concurrency,
		FailFast:    *failFast,
	})
	return runner.Run(ctx, reader, a.stdout)
}

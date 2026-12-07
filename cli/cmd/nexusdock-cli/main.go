package main

import (
	"context"
	"os"
	"os/signal"
	"syscall"

	"github.com/uvwt/nexusdock-workers/cli/internal/cli"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	app := cli.New(os.Stdin, os.Stdout, os.Stderr)
	os.Exit(app.Run(ctx, os.Args[1:]))
}

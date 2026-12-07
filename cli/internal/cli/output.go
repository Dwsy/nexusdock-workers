package cli

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"strings"
	"text/tabwriter"
)

// OutputFormat controls how CLI commands render results.
type OutputFormat int

const (
	FormatHuman OutputFormat = iota
	FormatJSON
	FormatJSONL
	FormatRaw
)

func writeJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false)
	return enc.Encode(v)
}

func writeJSONLine(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	return enc.Encode(v)
}

func writeRawJSON(w io.Writer, raw json.RawMessage, format OutputFormat) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	if format == FormatJSONL {
		var compact bytes.Buffer
		if err := json.Compact(&compact, trimmed); err == nil {
			_, err = fmt.Fprintln(w, compact.String())
			return err
		}
		_, err := fmt.Fprintln(w, string(trimmed))
		return err
	}
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, trimmed, "", "  "); err == nil {
		_, err = fmt.Fprintln(w, pretty.String())
		return err
	}
	_, err := fmt.Fprintln(w, string(trimmed))
	return err
}

func newTabWriter(w io.Writer) *tabwriter.Writer {
	return tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
}

func boolLabel(b bool, yes, no string) string {
	if b {
		return yes
	}
	return no
}

func truncate(s string, max int) string {
	s = strings.ReplaceAll(strings.TrimSpace(s), "\n", " ")
	if max <= 0 || len(s) <= max {
		return s
	}
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	if max <= 3 {
		return string(runes[:max])
	}
	return string(runes[:max-3]) + "..."
}

// stringSliceFlag collects repeatable flag values.
type stringSliceFlag []string

func (s *stringSliceFlag) String() string { return strings.Join(*s, ",") }
func (s *stringSliceFlag) Set(v string) error {
	*s = append(*s, v)
	return nil
}

// parseFlags parses flags even when interspersed with positional arguments
// (Go's standard flag.FlagSet stops at the first non-flag token).
// Returns remaining positional arguments in original order.
func parseFlags(fs *flag.FlagSet, args []string) ([]string, error) {
	var flagArgs []string
	var posArgs []string

	type boolFlagger interface{ IsBoolFlag() bool }

	for i := 0; i < len(args); i++ {
		tok := args[i]
		if tok == "--" {
			posArgs = append(posArgs, args[i+1:]...)
			break
		}
		if len(tok) < 2 || tok[0] != '-' {
			posArgs = append(posArgs, tok)
			continue
		}
		name := strings.TrimLeft(tok, "-")
		if name == "" {
			posArgs = append(posArgs, tok)
			continue
		}
		if eq := strings.IndexByte(name, '='); eq >= 0 {
			flagArgs = append(flagArgs, tok)
			continue
		}
		f := fs.Lookup(name)
		if f == nil {
			// Let fs.Parse produce the standard unknown flag error (or handle -h/-help).
			flagArgs = append(flagArgs, tok)
			continue
		}
		flagArgs = append(flagArgs, tok)
		if bf, ok := f.Value.(boolFlagger); ok && bf.IsBoolFlag() {
			continue
		}
		if i+1 < len(args) {
			i++
			flagArgs = append(flagArgs, args[i])
		}
	}
	if err := fs.Parse(flagArgs); err != nil {
		return nil, err
	}
	posArgs = append(posArgs, fs.Args()...)
	return posArgs, nil
}

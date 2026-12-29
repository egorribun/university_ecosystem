package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestFileProcessorOmitsSentryIntegration(t *testing.T) {
	fset := token.NewFileSet()

	mainBytes, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatalf("read main.go: %v", err)
	}
	mainFile, err := parser.ParseFile(fset, "main.go", mainBytes, 0)
	if err != nil {
		t.Fatalf("parse main.go: %v", err)
	}

	for _, imp := range mainFile.Imports {
		importPath, err := strconv.Unquote(imp.Path.Value)
		if err != nil {
			t.Fatalf("unquote import %s: %v", imp.Path.Value, err)
		}
		if importPath == "github.com/getsentry/sentry-go" {
			t.Errorf("main.go must not import %q", importPath)
		}
	}

	ast.Inspect(mainFile, func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.FuncDecl:
			if node.Name.Name == "initSentry" {
				t.Errorf("main.go must not declare initSentry")
			}
		case *ast.CallExpr:
			if ident, ok := node.Fun.(*ast.Ident); ok && ident.Name == "initSentry" {
				t.Errorf("main.go must not call initSentry")
			}
		}
		return true
	})

	configPath := filepath.Join("..", "..", "internal", "config", "config.go")
	configBytes, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatalf("read %s: %v", configPath, err)
	}
	configFile, err := parser.ParseFile(fset, configPath, configBytes, 0)
	if err != nil {
		t.Fatalf("parse %s: %v", configPath, err)
	}

	ast.Inspect(configFile, func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.Field:
			for _, name := range node.Names {
				if name.Name == "SentryDSN" {
					t.Errorf("config.go must not declare SentryDSN")
				}
			}
			if node.Tag != nil {
				tag, err := strconv.Unquote(node.Tag.Value)
				if err != nil {
					t.Fatalf("unquote struct tag %s: %v", node.Tag.Value, err)
				}
				if strings.Contains(tag, "sentry_dsn") {
					t.Errorf("config.go must not tag sentry_dsn (%s)", node.Tag.Value)
				}
			}
		case *ast.ValueSpec:
			for _, name := range node.Names {
				if name.Name == "SentryDSN" {
					t.Errorf("config.go must not declare SentryDSN")
				}
			}
		case *ast.BasicLit:
			if node.Kind == token.STRING {
				value, err := strconv.Unquote(node.Value)
				if err != nil {
					t.Fatalf("unquote string literal %s: %v", node.Value, err)
				}
				if value == "sentry_dsn" {
					t.Errorf("config.go must not bind sentry_dsn")
				}
			}
		}
		return true
	})
}

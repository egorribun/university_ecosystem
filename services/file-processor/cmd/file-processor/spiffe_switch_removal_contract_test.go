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

	"github.com/university-ecosystem/file-processor/internal/config"
)

func TestFileProcessorOmitsGRPCSpiffeSwitch(t *testing.T) {
	fset := token.NewFileSet()

	configPath := filepath.Join("..", "..", "internal", "config", "config.go")
	configBytes, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatalf("read %s: %v", configPath, err)
	}
	configFile, err := parser.ParseFile(fset, configPath, configBytes, 0)
	if err != nil {
		t.Fatalf("parse %s: %v", configPath, err)
	}

	configFields := make(map[string]bool)
	ast.Inspect(configFile, func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.TypeSpec:
			if node.Name.Name != "Config" {
				return true
			}
			structType, ok := node.Type.(*ast.StructType)
			if !ok || structType.Fields == nil {
				return true
			}
			for _, field := range structType.Fields.List {
				for _, name := range field.Names {
					configFields[name.Name] = true
				}
			}
		case *ast.BasicLit:
			if node.Kind != token.STRING {
				return true
			}
			value, unquoteErr := strconv.Unquote(node.Value)
			if unquoteErr != nil {
				t.Fatalf("unquote string literal %s: %v", node.Value, unquoteErr)
			}
			for _, forbidden := range []string{"spiffe_enabled", "allowed_client_spiffe_ids"} {
				if strings.Contains(value, forbidden) {
					t.Errorf("config.go must not contain string literal %q (found %s)", forbidden, node.Value)
				}
			}
		}
		return true
	})

	for _, forbiddenField := range []string{"SpiffeEnabled", "AllowedClientSpiffeIDs"} {
		if configFields[forbiddenField] {
			t.Errorf("config.go must not declare Config.%s", forbiddenField)
		}
	}
	for _, requiredField := range []string{
		"SpiffeEndpointSocket",
		"SpiffeTrustDomain",
		"SpiffeMyID",
		"InternalHTTPMTLSEnabled",
		"BackendSpiffeID",
	} {
		if !configFields[requiredField] {
			t.Errorf("config.go must still declare Config.%s", requiredField)
		}
	}

	mainBytes, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatalf("read main.go: %v", err)
	}
	mainFile, err := parser.ParseFile(fset, "main.go", mainBytes, 0)
	if err != nil {
		t.Fatalf("parse main.go: %v", err)
	}

	const spiffeImport = "github.com/university-ecosystem/services/pkg/spiffe"
	for _, imp := range mainFile.Imports {
		importPath, unquoteErr := strconv.Unquote(imp.Path.Value)
		if unquoteErr != nil {
			t.Fatalf("unquote main.go import %s: %v", imp.Path.Value, unquoteErr)
		}
		if importPath == spiffeImport {
			t.Errorf("main.go must not import %q", spiffeImport)
		}
	}

	forbiddenMainIdents := map[string]bool{
		"initSpiffeClient":          true,
		"initSpiffeClientFunc":      true,
		"newSpiffeClientFunc":       true,
		"closeSpiffeClientFunc":     true,
		"closeSpiffeClientOnExit":   true,
		"grpcServerCredentialsFunc": true,
	}
	ast.Inspect(mainFile, func(n ast.Node) bool {
		ident, ok := n.(*ast.Ident)
		if ok && forbiddenMainIdents[ident.Name] {
			t.Errorf("main.go must not declare or reference %s", ident.Name)
		}
		return true
	})

	jwksBytes, err := os.ReadFile("jwks_mtls.go")
	if err != nil {
		t.Fatalf("read jwks_mtls.go: %v", err)
	}
	jwksFile, err := parser.ParseFile(fset, "jwks_mtls.go", jwksBytes, 0)
	if err != nil {
		t.Fatalf("parse jwks_mtls.go: %v", err)
	}

	hasSpiffeImport := false
	for _, imp := range jwksFile.Imports {
		importPath, unquoteErr := strconv.Unquote(imp.Path.Value)
		if unquoteErr != nil {
			t.Fatalf("unquote jwks_mtls.go import %s: %v", imp.Path.Value, unquoteErr)
		}
		if importPath == spiffeImport {
			hasSpiffeImport = true
		}
	}
	if !hasSpiffeImport {
		t.Errorf("jwks_mtls.go must still import %q", spiffeImport)
	}

	t.Run("spiffe env cannot bypass release gRPC mTLS validation", func(t *testing.T) {
		for _, fileEnv := range []string{
			"FP_NATS_URL_FILE",
			"FP_MINIO_ACCESS_KEY_FILE",
			"FP_MINIO_SECRET_KEY_FILE",
			"FP_PROCESSING_CAPABILITY_SECRET_FILE",
			"FP_JWT_SECRET_FILE",
			"FP_REVOCATION_REDIS_URL_FILE",
		} {
			prev, existed := os.LookupEnv(fileEnv)
			if err := os.Unsetenv(fileEnv); err != nil {
				t.Fatalf("unset %s: %v", fileEnv, err)
			}
			t.Cleanup(func() {
				if existed {
					if err := os.Setenv(fileEnv, prev); err != nil {
						t.Errorf("restore %s: %v", fileEnv, err)
					}
					return
				}
				if err := os.Unsetenv(fileEnv); err != nil {
					t.Errorf("clear %s: %v", fileEnv, err)
				}
			})
		}

		t.Setenv("FP_GRPC_TLS_CERT_FILE", "")
		t.Setenv("FP_GRPC_TLS_KEY_FILE", "")
		t.Setenv("FP_GRPC_CLIENT_CA_FILE", "")
		t.Setenv("FP_GRPC_ALLOWED_CLIENT_URIS", "")
		t.Setenv("FP_INTERNAL_HTTP_MTLS_ENABLED", "false")
		t.Setenv("FP_RSA_PUBLIC_KEY_PEM", "")
		t.Setenv("FP_RSA_PUBLIC_KEY_FILE", "")
		t.Setenv("FP_JWKS_URL", "")
		t.Setenv("FP_ENVIRONMENT", "production")
		t.Setenv("FP_PROCESSING_CAPABILITY_SECRET", strings.Repeat("abcd", 8)+"!")
		t.Setenv("FP_MINIO_SECURE", "true")
		t.Setenv("FP_MINIO_ACCESS_KEY", "prod-minio-user-1234")
		t.Setenv("FP_MINIO_SECRET_KEY", "prod-minio-secret-5678")
		t.Setenv("FP_TEMPORAL_TLS_DISABLED", "false")
		t.Setenv("FP_OTLP_INSECURE", "false")
		t.Setenv("FP_JWT_SECRET", "prod-jwt-signing-key-value-987654")
		t.Setenv("FP_SPIFFE_ENABLED", "true")

		_, err := config.Load()
		if err == nil {
			t.Fatalf("config.Load() succeeded with FP_SPIFFE_ENABLED=true and missing gRPC TLS files")
		}
		if !strings.Contains(err.Error(), "FP_GRPC_TLS_CERT_FILE") {
			t.Fatalf("expected error mentioning FP_GRPC_TLS_CERT_FILE, got %v", err)
		}
	})
}

package hub

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"

	"go.uber.org/goleak"
)

var testHubs sync.Map

// trackTestHub centralises cleanup for tests that construct a Hub without a
// *testing.T parameter. Production callers use Hub.Stop directly; this registry
// exists only in the test binary so every limiter and Run loop is drained before
// goleak inspects the process.
// The optional error preserves compatibility with the immutable benchmark
// overlay's trackTestHub(NewHub(...)) call after NewHub became fallible.
// Never register or benchmark a failed constructor result.
func trackTestHub(h *Hub, constructorErrors ...error) *Hub {
	if len(constructorErrors) > 1 {
		panic("multiple ws-hub fixture constructor results")
	}
	if len(constructorErrors) == 1 && constructorErrors[0] != nil {
		panic(constructorErrors[0])
	}
	if h == nil {
		panic("nil ws-hub test fixture")
	}
	testHubs.Store(h, struct{}{})
	return h
}

func stopTrackedTestHubs() {
	testHubs.Range(func(key, _ any) bool {
		key.(*Hub).Stop()
		return true
	})
}

func TestMain(m *testing.M) {
	code := m.Run()
	stopTrackedTestHubs()
	opts := []goleak.Option{
		goleak.IgnoreTopFunction("net/http.(*Transport).startDialConnForLocked"),
		goleak.IgnoreTopFunction("net/http.(*Transport).dialConn"),
		goleak.IgnoreTopFunction("net.(*Resolver).lookupIP"),
		goleak.IgnoreTopFunction("net.(*Resolver).lookupIPAddr"),
		goleak.IgnoreTopFunction("net.(*Resolver).lookupIP.func1"),
		goleak.IgnoreTopFunction("net.(*Resolver).lookupIP.func2"),
		goleak.IgnoreTopFunction("syscall.SyscallN"),
		goleak.IgnoreTopFunction("syscall.syscalln"),
		goleak.IgnoreTopFunction("syscall.GetAddrInfoW"),
		goleak.IgnoreTopFunction("internal/singleflight.(*Group).doCall"),
		goleak.IgnoreTopFunction("sync.runtime_notifyListWait"),
		goleak.IgnoreTopFunction("sync.(*Cond).Wait"),
	}
	if err := goleak.Find(opts...); err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		code = 1
	}
	os.Exit(code)
}

func TestGoleakIgnoreOptions_NoStaleUnversionedHttprc(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "goleak_test.go", nil, 0)
	if err != nil {
		t.Fatalf("parse goleak_test.go: %v", err)
	}

	var stale []string
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "TestMain" || fn.Body == nil {
			continue
		}
		ast.Inspect(fn.Body, func(node ast.Node) bool {
			lit, ok := node.(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				return true
			}
			val, err := strconv.Unquote(lit.Value)
			if err != nil {
				return true
			}
			if strings.HasPrefix(val, "github.com/lestrrat-go/httprc.") {
				stale = append(stale, val)
			}
			return true
		})
	}
	if len(stale) > 0 {
		t.Fatalf("stale unversioned httprc goleak ignore rules present: %v", stale)
	}
}

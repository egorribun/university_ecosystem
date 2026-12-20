// Module hooks that let ws_load.js run under Node: every `k6` import resolves to
// a stub the test installs on globalThis.__k6. The stubs model only the parts of
// k6 that ws_load.js uses, so this checks the script's own logic, not k6.
// The importing script carries a ?case=N query; repeating it on the stub URL makes
// every test evaluate fresh stubs instead of the first test's cached ones.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "k6" || specifier.startsWith("k6/")) {
    const query = (context.parentURL || "").split("?")[1];
    return {
      url: `k6-shim:${specifier}${query ? `?${query}` : ""}`,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}

const NAMED = {
  k6: ["sleep"],
  "k6/metrics": ["Counter", "Trend"],
  "k6/data": ["SharedArray"],
};

export async function load(url, context, nextLoad) {
  if (!url.startsWith("k6-shim:")) return nextLoad(url, context);
  const name = url.slice("k6-shim:".length).split("?")[0];
  const key = JSON.stringify(name);
  const named = (NAMED[name] || [])
    .map((item) => `export const ${item} = globalThis.__k6[${key}].${item};`)
    .join("\n");
  return {
    format: "module",
    shortCircuit: true,
    source: `export default globalThis.__k6[${key}];\n${named}\n`,
  };
}

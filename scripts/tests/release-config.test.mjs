import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

function readJson(relativePath) {
  return JSON.parse(
    readFileSync(path.join(repositoryRoot, relativePath), "utf8"),
  );
}

test("release plugins are explicit, resolvable, and exclude npm publishing", () => {
  const releaseConfig = readJson(".releaserc.json");
  const plugins = releaseConfig.plugins.map((entry) =>
    Array.isArray(entry) ? entry[0] : entry,
  );

  assert.deepEqual(plugins, [
    "@semantic-release/commit-analyzer",
    "@semantic-release/release-notes-generator",
    "@semantic-release/changelog",
    "@semantic-release/exec",
    "@semantic-release/github",
  ]);
  assert.ok(!plugins.includes("@semantic-release/npm"));
  for (const plugin of plugins) {
    assert.doesNotThrow(() => import.meta.resolve(plugin));
  }
});

test("only the reviewed flag daemon commit is exempt from a major release", () => {
  const releaseConfig = readJson(".releaserc.json");
  const analyzer = releaseConfig.plugins.find(
    (entry) =>
      Array.isArray(entry) && entry[0] === "@semantic-release/commit-analyzer",
  );
  assert.ok(analyzer);
  assert.deepEqual(analyzer[1], {
    releaseRules: [
      {
        breaking: true,
        header:
          "chore!: take the flag daemon out of the chart, the deployment and the stands",
        release: "minor",
      },
    ],
  });
});

test("the GitHub Release publishes the attested image digest inventory", () => {
  const releaseConfig = readJson(".releaserc.json");
  const githubPlugin = releaseConfig.plugins.find(
    (entry) => Array.isArray(entry) && entry[0] === "@semantic-release/github",
  );
  assert.ok(githubPlugin);
  assert.deepEqual(githubPlugin[1].assets, [
    {
      path: "artifacts/release-images/release-image-manifest.json",
      label: "Release image digest manifest",
    },
    {
      path: "artifacts/release-images/release-image-manifest.json.sha256",
      label: "Release image digest manifest checksum",
    },
  ]);
});

test("the npm transitive dependency resolves only to the audited local bridge", () => {
  const packageDocument = readJson("package.json");
  const lockDocument = readJson("package-lock.json");

  assert.equal(
    packageDocument.devDependencies["runner-npm-cli-bridge"],
    "file:tools/npm-cli-shim",
  );
  assert.equal(packageDocument.devDependencies.npm, undefined);
  assert.equal(packageDocument.overrides.npm, "$runner-npm-cli-bridge");
  assert.equal(
    lockDocument.packages["tools/npm-cli-shim"].name,
    "runner-npm-cli-bridge",
  );
  assert.deepEqual(lockDocument.packages["node_modules/npm"], {
    resolved: "tools/npm-cli-shim",
    link: true,
  });
  assert.equal(
    Object.keys(lockDocument.packages).some((entry) =>
      entry.startsWith("node_modules/npm/node_modules/"),
    ),
    false,
  );
});

test("the token-bearing release step bypasses npm and verifies the toolchain first", () => {
  const workflow = readFileSync(
    path.join(repositoryRoot, ".github", "workflows", "release.yml"),
    "utf8",
  );
  const verifyIndex = workflow.indexOf("run: npm run test:release-toolchain");
  const releaseIndex = workflow.indexOf(
    "node node_modules/semantic-release/bin/semantic-release.js",
  );

  assert.ok(
    verifyIndex >= 0,
    "release workflow must verify its local toolchain",
  );
  assert.ok(releaseIndex > verifyIndex, "release must run after verification");
  assert.doesNotMatch(workflow, /run:\s+npx\s+semantic-release/u);
});

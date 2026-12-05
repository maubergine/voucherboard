// Per-platform releases: release-please-config.json, the paths each platform's release counts
// (scripts/lib/release-paths.mjs), the TestFlight opt-out, and the store workflows' "already sent" check
// (scripts/lib/deployed.mjs), and TestFlight refreshes (scripts/lib/testflight-refresh.mjs). No network.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { CommitSplit } = require("release-please/build/src/util/commit-split");
const { CommitExclude } = require("release-please/build/src/util/commit-exclude");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const config = JSON.parse(read("release-please-config.json"));
// Every platform's version, from its own manifest (.release-please-manifest.<component>.json).
const manifest = Object.assign({}, ...Object.values(config.packages).map((c) => JSON.parse(read(`.release-please-manifest.${c.component}.json`))));
let lib, dep, tfr;
test.before(async () => {
  lib = await import("../scripts/lib/release-paths.mjs");
  dep = await import("../scripts/lib/deployed.mjs");
  tfr = await import("../scripts/lib/testflight-refresh.mjs");
});

test("four platforms, each released on its own, as <platform>-v<version>, through approved pull requests", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(config.packages).map(([p, c]) => [c.component, p])),
    { chrome: "extension", firefox: "apps/firefox", safari: "apps/safari", ios: "apps/mobile/ios" });
  assert.deepEqual(Object.keys(manifest).sort(), Object.keys(config.packages).sort());
  assert.equal(config["separate-pull-requests"], true);
  assert.equal(config["include-component-in-tag"], true);
  assert.equal(config["tag-separator"], "-");
  assert.equal(config["include-v-in-tag"], true);
  assert.match(config["bootstrap-sha"], /^f3dc7ef[0-9a-f]{33}$/, "chore(release): 0.13.2");
});

test("each platform has its own manifest holding only its version, so release pull requests never edit the same file", () => {
  assert.ok(!fs.existsSync(path.join(ROOT, ".release-please-manifest.json")), "no shared manifest");
  const ps = lib.platforms(config);
  assert.deepEqual(ps.map((p) => p.component), ["chrome", "firefox", "safari", "ios"]);
  for (const p of ps) {
    assert.equal(p.manifest, `.release-please-manifest.${p.component}.json`);
    assert.deepEqual(Object.keys(JSON.parse(read(p.manifest))), [p.path], p.manifest);
  }
  const script = read("scripts/release-please.mjs");
  assert.match(script, /Manifest\.fromManifest\(github, [^,]+, "release-please-config\.json", p\.manifest, \{\}, p\.path\)/, "each run limited to one platform and its manifest");
  assert.ok(script.indexOf("createReleases()") < script.indexOf("createPullRequests()"), "every platform tags before any opens a pull request");
});

test("releases start as drafts with their tags, and are published once their files are attached (immutable releases)", () => {
  assert.equal(config.draft, true);
  assert.equal(config["force-tag-creation"], true, "a draft's tag, so release-please finds the release next time");
  const drafts = Object.values(config.packages).filter((c) => c.draft !== false).map((c) => c.component);
  assert.deepEqual(drafts, ["chrome", "firefox", "safari"], "iOS has no files: published at once");
  const publish = 'gh release edit "$TAG" --repo "$GITHUB_REPOSITORY" --draft=false';
  for (const [f, n] of [["release.yml", 2], ["safari-release.yml", 1]]) {
    const yml = read(`.github/workflows/${f}`);
    const uploads = [...yml.matchAll(/^ +gh release upload .*\n +(.*)$/gm)].map((m) => m[1]);
    assert.deepEqual(uploads, Array(n).fill(publish), `${f}: each upload, then publish`);
  }
  assert.match(read(".github/workflows/safari-release.yml"), /--json isDraft --jq \.isDraft/);
});

test("each platform's version file holds its manifest version", () => {
  assert.equal(JSON.parse(read("extension/manifest.json")).version, manifest.extension);
  assert.equal(JSON.parse(read("apps/firefox/version.json")).version, manifest["apps/firefox"]);
  assert.equal(lib.marketingVersion(read("apps/safari/project.yml")), manifest["apps/safari"]);
  assert.equal(lib.marketingVersion(read("apps/mobile/ios/project.yml")), manifest["apps/mobile/ios"]);
  for (const f of ["apps/safari/project.yml", "apps/mobile/ios/project.yml"])
    assert.match(read(f), /^ {4}MARKETING_VERSION: "[\d.]+" # x-release-please-version$/m, f);
});

test("no platform is below 0.13.2, the last shared version, and none has a version forced", () => {
  const n = (v) => v.split(".").map(Number);
  for (const [p, v] of Object.entries(manifest)) {
    assert.match(v, /^\d+\.\d+\.\d+$/, p);
    const [a, b, c] = n(v);
    assert.ok(a > 0 || b > 13 || (b === 13 && c >= 2), `${p} ${v}`);
  }
  for (const c of Object.values(config.packages)) assert.equal(c["release-as"], undefined, c.component);
});

test("iOS counts the shared mobile code and exactly the extension/src files the app ships: engine.html's and the council view's", () => {
  const html = read("apps/mobile/www/engine.html");
  const engine = [...html.matchAll(/<script src="core\/(\w+)\.js">/g)].map((m) => m[1]);
  const yml = read("apps/mobile/ios/project.yml");
  const copied = /for f in ([\w ]+); do/.exec(yml)[1].split(" ");
  const council = [...yml.matchAll(/\$SRC\/(\w+)\.js"/g)].map((m) => m[1]);
  assert.ok(engine.length > 5);
  assert.deepEqual([...copied].sort(), [...engine].sort(), "project.yml copies what engine.html loads");
  assert.deepEqual(council, ["buyfill"]);
  const want = [...engine, ...council].map((f) => `extension/src/${f}.js`).sort();
  const extra = config.packages["apps/mobile/ios"]["additional-paths"];
  assert.deepEqual(extra.filter((p) => p.startsWith("apps/")), ["apps/mobile/www", "apps/mobile/council"]);
  assert.deepEqual(extra.filter((p) => !p.startsWith("apps/")).sort(), want);
});

test("each file counts for the platforms that ship it", () => {
  const owners = (f) => lib.owners(f, config).sort();
  assert.deepEqual(owners("extension/src/zones.js"), ["chrome", "firefox", "ios", "safari"]);
  assert.deepEqual(owners("extension/src/app.js"), ["chrome", "firefox", "safari"]);
  assert.deepEqual(owners("extension/guide/README.md"), ["chrome", "firefox", "safari"]);
  assert.deepEqual(owners("extension/manifest.json"), ["chrome", "firefox", "safari"]);
  assert.deepEqual(owners("scripts/package.mjs"), ["chrome"]);
  assert.deepEqual(owners("scripts/lib/firefox-manifest.mjs"), ["firefox"]);
  assert.deepEqual(owners("apps/safari/extension.sh"), ["safari"]);
  assert.deepEqual(owners("apps/mobile/www/engine.js"), ["ios"]);
  assert.deepEqual(owners("apps/mobile/council/council.js"), ["ios"]);
  assert.deepEqual(owners("apps/mobile/android/app/build.gradle.kts"), [], "Android will be its own package");
  assert.deepEqual(owners("apps/mobile/BRIDGE.md"), []);
  assert.deepEqual(owners("apps/mobile/ios/AppStore/metadata/en-GB/description.txt"), []);
});

test("Dependabot's files release nothing: the root lockfile is dev-only, and workflows ship in no artefact", () => {
  for (const f of ["package.json", "package-lock.json", ".github/workflows/ci.yml", ".github/dependabot.yml", ".github/actions/setup-xcode/action.yml"])
    assert.deepEqual(lib.owners(f, config), [], f);
  const dependabot = read(".github/dependabot.yml");
  assert.deepEqual([...dependabot.matchAll(/package-ecosystem: ([\w-]+)/g)].map((m) => m[1]).sort(), ["github-actions", "npm"]);
  assert.deepEqual([...dependabot.matchAll(/directory: (\S+)/g)].map((m) => m[1]), ["/", "/"]);
});

// release-please's own split and exclude, on the files scripts/release-please.mjs hands it.
const split = (files) => {
  const commit = { sha: "x", message: "fix: x", files: lib.withAdditional(files, config) };
  const paths = Object.keys(config.packages);
  const by = new CommitSplit({ includeEmpty: true, packagePaths: paths }).split([commit]);
  for (const p of paths) by[p] = by[p] || [];
  const kept = new CommitExclude(Object.fromEntries(Object.entries(config.packages).map(([p, c]) => [p, { excludePaths: c["exclude-paths"] }]))).excludeCommits(by);
  return Object.entries(kept).filter(([, c]) => c.length).map(([p]) => config.packages[p].component).sort();
};

test("release-please counts a commit for every platform its files belong to", () => {
  assert.deepEqual(split(["extension/src/planner.js", "test/planner.test.js"]), ["chrome", "firefox", "ios", "safari"]);
  assert.deepEqual(split(["extension/src/app.js"]), ["chrome", "firefox", "safari"]);
  assert.deepEqual(split(["apps/mobile/ios/AppStore/metadata/en-GB/description.txt"]), []);
  assert.deepEqual(split(["apps/mobile/ios/AppStore/notes.txt", "apps/mobile/www/views.js"]), ["ios"]);
  assert.deepEqual(split(["apps/mobile/ios/Voucherboard/App/AppModel.swift"]), ["ios"]);
  assert.deepEqual(split(["apps/mobile/android/app/build.gradle.kts"]), []);
  assert.deepEqual(split(["package-lock.json", "package.json"]), []);
  assert.deepEqual(split(["scripts/lib/firefox-manifest.mjs"]), ["firefox"]);
  assert.deepEqual(lib.withAdditional(["README.md"], config), ["README.md"], "unchanged when nothing is shared");
});

test("a push opts out of its TestFlight build with [skip testflight]", () => {
  assert.ok(lib.SKIP_TESTFLIGHT.test("fix(ios): wording\n\n[skip testflight]"));
  assert.ok(lib.SKIP_TESTFLIGHT.test("chore: x [Skip TestFlight]"));
  assert.ok(!lib.SKIP_TESTFLIGHT.test("fix(ios): skip testflight builds"));
  assert.equal(lib.releaseBranch("ios"), "release-please--branches--main--components--ios");
});

test("a store is only sent a release once: the newest success at its URL", () => {
  const url = "https://github.com/maubergine/voucherboard/releases/tag/chrome-v0.14.0";
  const statuses = { 3: { state: "failure", environment_url: url }, 2: { state: "success", environment_url: url.replace("0.14.0", "0.13.3") }, 1: { state: "success", environment_url: url } };
  const ds = [{ id: 3 }, { id: 2 }, { id: 1 }];
  assert.equal(dep.deployedAt(ds, (d) => statuses[d.id], url).id, 1);
  assert.equal(dep.deployedAt(ds.slice(0, 2), (d) => statuses[d.id], url), null);
  assert.equal(dep.deployedAt([{ id: 4 }], () => undefined, url), null, "no status yet");
  assert.equal(dep.deployedAt(undefined, () => undefined, url), null);
});

test("TestFlight refreshes the newest upload once it's 60 days old, and only an approved one", () => {
  const gh = "https://github.com/maubergine/voucherboard";
  const rel = `${gh}/releases/tag/ios-v0.14.0`, main = `${gh}/commit/${"a".repeat(40)}`;
  const now = Date.parse("2026-11-22T12:00:00Z"), ago = (d) => new Date(now - d * tfr.DAY_MS).toISOString();
  assert.equal(tfr.refreshDue([], now, 60).due, false);
  assert.equal(tfr.refreshDue([{ env: "app-store", url: rel, at: ago(59) }], now, 60).due, false);
  const due = tfr.refreshDue([{ env: "app-store", url: main, at: ago(80) }, { env: "app-store", url: rel, at: ago(61), runId: "7" }], now, 60);
  assert.equal(due.due, true);
  assert.equal(due.last.url, rel, "the newest upload, not the oldest");
  assert.equal(due.last.runId, "7");
  // A refresh resets the clock, and the next one starts from it (its run saved the archive again).
  const again = [{ env: "app-store", url: rel, at: ago(130) }, { env: "app-store-refresh", url: rel, at: ago(70), runId: "9" }];
  assert.equal(tfr.refreshDue(again, now, 60).last.runId, "9");
  assert.equal(tfr.refreshDue([...again, { env: "app-store", url: main, at: ago(3) }], now, 60).due, false, "a release in the meantime");
  assert.throws(() => tfr.refreshDue([{ env: "app-store-refresh", url: rel, at: ago(61) }], now, 60), /never approved/);
});

test("a refresh finds its upload's run, and what it built", () => {
  assert.equal(tfr.runOf({ log_url: "https://github.com/o/r/actions/runs/123/job/456" }), "123");
  assert.equal(tfr.runOf({}), "");
  assert.deepEqual(tfr.builtFrom("https://github.com/o/r/releases/tag/ios-v0.14.0", "o/r"), { ref: "ios-v0.14.0", version: "0.14.0" });
  assert.deepEqual(tfr.builtFrom(`https://github.com/o/r/commit/${"b".repeat(40)}`, "o/r"), { ref: "b".repeat(40), version: "" });
  assert.equal(tfr.builtFrom("https://github.com/o/r/releases/tag/chrome-v0.14.0", "o/r"), null);
  assert.equal(tfr.builtFrom("https://github.com/x/y/releases/tag/ios-v0.14.0", "o/r"), null, "another repository");
  assert.equal(tfr.builtFrom("x\narchive_run=1\nhttps://github.com/o/r/releases/tag/ios-v0.14.0", "o/r"), null, "a newline");
});

test("a refresh re-signs only an archive attested by ios-release.yml on main, in its own run", () => {
  const yml = read(".github/workflows/ios-release.yml");
  assert.match(yml, /uses: actions\/attest-build-provenance@[0-9a-f]{40} # v/);
  assert.match(yml, /gh attestation verify "\$zip" --repo "\$GITHUB_REPOSITORY" --source-ref refs\/heads\/main/);
  assert.match(yml, /--signer-workflow "\$GITHUB_REPOSITORY\/\.github\/workflows\/ios-release\.yml"/);
  assert.match(yml, /--jq '\.\[\]\.verificationResult\.signature\.certificate\.runInvocationURI'/);
  assert.match(yml, /grep -q "\/actions\/runs\/\$RUN\/"/);
});

test("a refresh re-signs only an archive from main's own release workflows", () => {
  const repo = { full_name: "o/r" };
  const run = { repository: repo, head_repository: repo, head_branch: "main", event: "push", path: ".github/workflows/release.yml" };
  assert.equal(tfr.trustedRun(run, "o/r"), true);
  assert.equal(tfr.trustedRun({ ...run, event: "schedule", path: ".github/workflows/testflight-refresh.yml@refs/heads/main" }, "o/r"), true);
  assert.equal(tfr.trustedRun({ ...run, head_repository: { full_name: "fork/r" } }, "o/r"), false);
  assert.equal(tfr.trustedRun({ ...run, head_branch: "feature" }, "o/r"), false);
  assert.equal(tfr.trustedRun({ ...run, event: "pull_request" }, "o/r"), false);
  assert.equal(tfr.trustedRun({ ...run, path: ".github/workflows/ci.yml" }, "o/r"), false);
  assert.equal(tfr.trustedRun(undefined, "o/r"), false);
  // A re-sign runs main's commit, not the tag's, and the bundle id comes from main's project.yml.
  const yml = read(".github/workflows/ios-release.yml");
  assert.match(yml, /ref: \$\{\{ needs\.check\.outputs\.archive_run != '' && github\.sha \|\|/);
  assert.doesNotMatch(yml, /REUSED_BUNDLE/);
});

test("every iOS upload saves its archive, and only a refresh of one skips approval", () => {
  const yml = read(".github/workflows/ios-release.yml");
  assert.match(yml, /name: ios-archive\n/);
  assert.match(yml, /name: \$\{\{ needs\.check\.outputs\.archive_run != '' && 'app-store-refresh' \|\| 'app-store' \}\}/);
  // ios-release.yml's jobs ask for these, which every caller must grant.
  for (const f of ["release.yml", "testflight.yml", "testflight-refresh.yml"]) {
    const w = read(`.github/workflows/${f}`);
    const calls = w.split(/\n  (?=[\w-]+:\n)/).filter((j) => j.includes("uses: ./.github/workflows/ios-release.yml"));
    assert.ok(calls.length, f);
    for (const j of calls) for (const p of ["actions: read", "id-token: write", "attestations: write"]) assert.match(j, new RegExp(`\\n      ${p}( #[^\\n]*)?\\n`), `${f}: ${p}`);
  }
  assert.match(read(".github/workflows/testflight-refresh.yml"), /group: app-store\n/);
});

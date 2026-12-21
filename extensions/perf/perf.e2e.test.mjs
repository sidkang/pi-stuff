import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { withTempDir } from "../../tests/extension-harness.mjs";

const supportedHosts = ["1.10.0"];
// npm prepends the repository's test dependencies (including old Pi versions).
// Test the actual host on PATH, excluding only this repository's npm bin dirs.
const repo = resolve(import.meta.dirname, "../..");
const hostPath = process.env.PATH?.split(delimiter).filter((dir) =>
	!(dir.startsWith(`${repo}/`) && dirname(dir).endsWith("/node_modules")),
).join(delimiter);

test("real Pi discovers the perf workspace manifest without sending a prompt", (t) => {
	const profile = withTempDir("pi-perf-e2e-");
	t.after(profile.cleanup);
	const env = {
		PATH: hostPath,
		HOME: profile.path,
		PI_CODING_AGENT_DIR: profile.path,
		PI_OFFLINE: "1",
	};
	const version = spawnSync("pi", ["--version"], { env, encoding: "utf8", timeout: 10_000 });
	assert.ifError(version.error);
	assert.equal(version.status, 0, version.stderr);
	assert.ok(supportedHosts.includes(version.stdout.trim()), `Untested Pi host ${version.stdout.trim()}`);
	const result = spawnSync("pi", [
		"--offline", "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--mode", "rpc", "-e", import.meta.dirname,
	], {
		cwd: profile.path,
		env,
		encoding: "utf8",
		input: `${JSON.stringify({ id: "perf-discovery", type: "get_commands" })}\n`,
		timeout: 10_000,
		killSignal: "SIGKILL",
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const payloads = result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
	const response = payloads.find((event) => event.type === "response" && event.id === "perf-discovery");
	assert.equal(response?.success, true, result.stdout + result.stderr);
	const commands = response.data.commands.filter((command) => command.name === "perf");
	assert.equal(commands.length, 1, result.stdout + result.stderr);
	assert.equal(commands[0].source, "extension");
	assert.equal(commands[0].sourceInfo.path, join(import.meta.dirname, "index.ts"));
});

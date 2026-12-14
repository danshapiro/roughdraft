import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SourceFileClient } from "/usr/local/lib/node_modules/roughdraft/packages/server/dist/source-file-client.js";

const [config] = JSON.parse(
  readFileSync(process.env.ROUGHDRAFT_FILE_SOURCES),
).sources;
const client = new SourceFileClient(config);
const { result: identity } = await client.request({ method: "identity" });
const { epoch, result: snapshot } = await client.request({
  method: "inspect",
  path: config.mappings[0].sourcePath,
});
assert.equal(config.sourceId, "garageserver-original-files");
assert.equal(identity.sourceId, config.sourceId);
assert.equal(identity.epoch, epoch);
assert.equal(snapshot.availability, "available");
assert.equal(identity.protocol, 1);
assert.equal(process.getuid(), 0);
console.log(epoch);

import fs from "node:fs";
import { pathToFileURL } from "node:url";
import {
  startSourceFileService,
  type SourceFileServiceConfig,
} from "./source-file-service.js";

export async function runSourceFileServiceCli(args: string[]): Promise<void> {
  if (args.length !== 2 || args[0] !== "--config")
    throw new Error(
      "Usage: roughdraft source-service --config /absolute/config.json",
    );
  const config = JSON.parse(
    fs.readFileSync(args[1], "utf8"),
  ) as SourceFileServiceConfig;
  const service = await startSourceFileService(config);
  console.log(
    JSON.stringify({
      severity: "info",
      event: "source-service.ready",
      sourceId: service.sourceId,
      epoch: service.epoch,
      socketPath: service.socketPath,
    }),
  );
  await new Promise<void>((resolve, reject) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      void service.close().then(resolve, reject);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  void runSourceFileServiceCli(process.argv.slice(2)).catch((error) => {
    console.error(
      JSON.stringify({
        severity: "error",
        event: "source-service.failed",
        message:
          error instanceof Error ? error.message : "Source service failed",
      }),
    );
    process.exitCode = 1;
  });

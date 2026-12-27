// Node 20 takes no glob after --test and Node 22 takes no folder, so the files are listed here.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

const folder = ".test-build/test";
const files = readdirSync(folder)
  .filter((name) => name.endsWith(".test.js"))
  .map((name) => `${folder}/${name}`);
process.exit(spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" }).status ?? 1);

// Compiles every code sample of the README and docs against the real types.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";

const folder = ".docs-check";
const pages = [
  "README.md",
  ...readdirSync("docs")
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/${name}`),
];
const given = `import type { Client as GivenClient, Guild, User } from "discord.js";
import type { MikoLink as GivenLink, MikoPlayer as GivenPlayer } from "@mikoradio/miko";
declare const given: {
  client: GivenClient; link: GivenLink; player: GivenPlayer; guild: Guild; user: User;
  guildId: string; voiceChannelId: string; textChannelId: string;
};
`;

rmSync(folder, { recursive: true, force: true });
mkdirSync(folder);
let count = 0;
for (const page of pages) {
  for (const [, code] of readFileSync(page, "utf8").matchAll(/^```(?:js|ts)\r?\n([\s\S]*?)^```/gm)) {
    const imports = code.match(/^import .*$/gm) ?? [];
    const body = code.replace(/^import .*$/gm, "");
    const names = "client, link, player, guild, user, guildId, voiceChannelId, textChannelId";
    writeFileSync(
      `${folder}/sample-${++count}.ts`,
      `// ${page}\n${given}${imports.join("\n")}\nexport async function sample() {\n  const { ${names} } = given;\n  {\n${body}\n  }\n}\n`,
    );
  }
}
writeFileSync(
  `${folder}/tsconfig.json`,
  JSON.stringify({
    extends: "../tsconfig.json",
    compilerOptions: { noUnusedLocals: false, rootDir: "..", paths: { "@mikoradio/miko": ["../src/index.ts"] } },
    include: ["*.ts"],
  }),
);
const { status } = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", folder], { stdio: "inherit" });
if (status === 0) {
  rmSync(folder, { recursive: true, force: true });
  console.log(`${count} code samples compile.`);
}
process.exit(status ?? 1);

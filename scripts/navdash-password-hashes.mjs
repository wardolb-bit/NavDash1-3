import { randomBytes, scryptSync } from "node:crypto";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

if (!stdin.isTTY) {
  console.error("Run this command in an interactive terminal.");
  process.exit(1);
}

const hiddenOutput = new Writable({
  write(_chunk, _encoding, done) {
    done();
  },
});
const input = createInterface({ input: stdin, output: hiddenOutput, terminal: true });

async function readPassword(account) {
  stdout.write(`${account} password (at least 16 characters, input hidden): `);
  const password = await input.question("");
  stdout.write("\n");
  return password;
}

function hash(password) {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${scryptSync(password, salt, 64).toString("hex")}`;
}

try {
  const bridge = await readPassword("Bridge");
  const ecr = await readPassword("ECR");
  if (bridge.length < 16 || ecr.length < 16 || bridge === ecr) {
    console.error("Choose two different passwords of at least 16 characters.");
    process.exitCode = 1;
  } else {
    stdout.write(`NAVDASH_BRIDGE_PASSWORD_HASH=${hash(bridge)}\n`);
    stdout.write(`NAVDASH_ECR_PASSWORD_HASH=${hash(ecr)}\n`);
  }
} finally {
  input.close();
}

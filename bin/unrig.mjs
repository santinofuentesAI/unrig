#!/usr/bin/env node
import { runCli } from "../src/cli/main.mjs";

const code = runCli(process.argv.slice(2));
process.exitCode = code;
